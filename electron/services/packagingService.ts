import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { path7za as path7zaRaw } from '7zip-bin';
import { resolveUnpackedBinary } from '../lib/binaries';
import { errorMessage, isCancelledMessage } from '../lib/errors';
import { createJobPool } from '../lib/jobSlot';
import { runAbortableProcess } from '../lib/process';
import { osStagingDir, unlinkQuietly, writeTempListFile } from '../lib/tempFiles';
import { formatBytes } from '../shared/format';
import { toSafeAsciiName } from '../shared/paths';
import type { PackageProgressEvent, PackageRequest, PackageResult } from '../shared/types';
import { listSystemDrives, scanFilesRecursive, scanSelectedFiles } from './diskService';

export type { PackMode, PackageProgressEvent, PackageRequest, PackageResult } from '../shared/types';

const path7za = resolveUnpackedBinary(path7zaRaw);
const packJob = createJobPool();

export function cancelPackaging(jobId?: string): boolean {
  return packJob.cancel(jobId);
}

/** Rút gọn thông báo lỗi thật từ stdout/stderr của 7za để hiển thị rõ cho người dùng. */
function summarize7zaFailure(
  phaseLabel: string,
  code: number | null,
  rawLines: string[],
  archivePath: string
): string {
  const meaningful = rawLines
    .map((l) => l.replace(/\r/g, '').trim())
    .filter((l) => l.length > 0 && !/^\d{1,3}%/.test(l) && !/^Open archive:|^Scanning|^Creating archive:|^Add new data/.test(l));

  const errorLines = meaningful.filter((l) =>
    /error|cannot|warning|no space|not enough|permission|read-only|file too large|denied|failed|broken|corrupt/i.test(l)
  );
  const picked = (errorLines.length > 0 ? errorLines : meaningful).slice(-4);
  const detailText = picked.join(' | ').slice(0, 420);

  let hint = '';
  if (/no space|not enough space|disk full/i.test(detailText)) {
    hint = 'Ổ lưu file nén hết dung lượng trống — hãy bấm "Lưu nén" chọn sang ổ khác còn nhiều chỗ hơn.';
  } else if (/file too large|4\s*gb|efbig/i.test(detailText)) {
    hint = 'File nén vượt giới hạn 4 GB của ổ FAT32 — hãy lưu sang ổ exFAT / APFS / NTFS.';
  } else if (/permission denied|read-only|access is denied|ero?fs|eacces/i.test(detailText)) {
    hint = 'Không có quyền ghi vào nơi lưu file nén (ổ chỉ đọc NTFS trên Mac hoặc bị khóa quyền) — hãy bấm "Lưu nén" chọn thư mục khác.';
  } else if (/cannot open|cannot find|no such file/i.test(detailText)) {
    hint = 'Không đọc được file nguồn hoặc file đã bị di chuyển / rút ổ giữa chừng.';
  }

  const parts = [`${phaseLabel} thất bại (mã ${code ?? 'null'})`];
  if (hint) parts.push(hint);
  if (detailText) parts.push(`Chi tiết 7za: ${detailText}`);
  parts.push(`Đích nén: ${archivePath}`);
  return parts.join(' — ');
}

/** Chạy 7za, đọc % từ output (-bsp1), giữ log lỗi để báo chi tiết khi thất bại. */
function run7za(
  args: string[],
  cwd: string,
  signal: AbortSignal,
  onPercent: (pct: number) => void,
  phaseLabel: string,
  archivePath: string
): Promise<void> {
  const collectedLines: string[] = [];
  return runAbortableProcess(path7za, {
    args,
    cwd,
    signal,
    windowsHide: true,
    onOutput: (chunk) => {
      const text = chunk.toString();
      const matches = text.match(/(\d{1,3})%/g);
      if (matches && matches.length > 0) {
        const last = parseInt(matches[matches.length - 1], 10);
        if (!Number.isNaN(last)) onPercent(Math.min(99, last));
      }
      for (const line of text.split(/\r?\n/)) {
        const clean = line.trim();
        if (!clean || /^\d{1,3}%/.test(clean)) continue;
        collectedLines.push(clean);
        if (collectedLines.length > 80) collectedLines.shift();
      }
    },
    formatExitError: (code) => summarize7zaFailure(phaseLabel, code, collectedLines, archivePath),
  });
}

/** Dung lượng trống (bytes) của thư mục đích, trả -1 nếu không đọc được. */
async function getDirFreeBytes(dir: string): Promise<number> {
  try {
    const statfsFn = (fsp as unknown as { statfs?: (p: string) => Promise<{ bavail: number; bsize: number }> }).statfs;
    if (typeof statfsFn !== 'function') return -1;
    const info = await statfsFn(dir);
    if (info && typeof info.bavail === 'number' && typeof info.bsize === 'number') {
      return info.bavail * info.bsize;
    }
  } catch {
    // Bỏ qua nếu hệ thống không hỗ trợ statfs
  }
  return -1;
}

/** Kiểm tra chỗ trống trước khi nén để báo sớm thay vì nén tới 89% mới lỗi đầy ổ. */
async function assertEnoughSpaceForArchive(stagingDir: string, archiveBytes: number, isCompressed7z: boolean) {
  if (archiveBytes <= 0) return;
  const freeBytes = await getDirFreeBytes(stagingDir);
  if (freeBytes < 0) return;
  // Zip Store hầu như giữ nguyên dung lượng gốc (+ 64MB header/tạm); 7z ước lượng bảo thủ ít nhất 60% + 64MB
  const neededBytes = (isCompressed7z ? Math.ceil(archiveBytes * 0.6) : archiveBytes) + 64 * 1024 * 1024;
  if (freeBytes < neededBytes) {
    throw new Error(
      `Ổ lưu file nén (${stagingDir}) không đủ dung lượng trống: cần tối thiểu ~${formatBytes(neededBytes)}, chỉ còn trống ${formatBytes(freeBytes)}. Hãy bấm nút "Lưu nén" để chọn sang ổ đĩa khác còn nhiều chỗ trống hơn.`
    );
  }
}

/** Nguồn có nằm trên thẻ nhớ / ổ rời Windows không (trên macOS mọi ổ SSD gắn ngoài đều nằm ở /Volumes nên KHÔNG coi là thẻ nhớ cấm ghi). */
async function isOnWindowsRemovableDrive(dir: string): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  try {
    const drives = await listSystemDrives();
    const resolved = path.resolve(dir).toLowerCase();
    return drives.some((d) => {
      if (!d.isRemovable || !d.mountPath) return false;
      const mount = path.resolve(d.mountPath).toLowerCase();
      return resolved === mount || resolved.startsWith(mount.endsWith(path.sep) ? mount : mount + path.sep);
    });
  } catch {
    return false;
  }
}

/** Kiểm tra file nén sau khi tạo (7za t) — hỏng là dừng, không upload file nén lỗi lên Drive. */
async function testArchive(archivePath: string, cwd: string, signal: AbortSignal, onPercent: (pct: number) => void) {
  await run7za(['t', '-bsp1', archivePath], cwd, signal, onPercent, 'Kiểm tra file nén (7za t)', archivePath);
}

const PACK_TEMP_DIR_NAME = '.framebackup_pack_tmp';

/**
 * Dọn các thư mục tạm `.framebackup_pack_tmp` và file nén tạm sót lại trong OS staging khi mở app.
 * Chỉ xóa đúng thư mục `.framebackup_pack_tmp` và file `.zip`/`.7z` trong `<tmp>/framebackup_staging`, không đụng file người dùng.
 */
export async function cleanupOrphanPackTempDirs(): Promise<number> {
  let removed = 0;
  // 1. Dọn file nén (.zip / .7z) còn sót trong thư mục tạm của hệ điều hành (rất hay gây đầy ổ Mac sau lỗi giữa chừng)
  try {
    const osBase = path.join(os.tmpdir(), 'framebackup_staging');
    const subEntries = await fsp.readdir(osBase, { withFileTypes: true });
    for (const sub of subEntries) {
      if (!sub.isDirectory()) continue;
      const subDir = path.join(osBase, sub.name);
      const files = await fsp.readdir(subDir, { withFileTypes: true }).catch(() => []);
      for (const f of files) {
        if (f.isFile() && /\.(zip|7z|tmp)$/i.test(f.name)) {
          await fsp.unlink(path.join(subDir, f.name)).catch(() => {});
          removed += 1;
        }
      }
    }
  } catch {
    // Chưa có thư mục tạm OS — bỏ qua
  }

  // 2. Dọn `.framebackup_pack_tmp` trên các ổ (Windows: ổ cố định; macOS: cả ổ gắn ngoài /Volumes/*)
  try {
    const drives = await listSystemDrives();
    const roots = drives
      .filter((d) => d.mountPath && (process.platform === 'darwin' ? d.mountPath.startsWith('/Volumes/') : !d.isRemovable))
      .map((d) => d.mountPath);
    for (const root of roots) {
      const topTmp = path.join(root, PACK_TEMP_DIR_NAME);
      try {
        const st = await fsp.stat(topTmp);
        if (st.isDirectory()) {
          await fsp.rm(topTmp, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // Không tồn tại hoặc không có quyền — bỏ qua
      }
      try {
        const dirents = await fsp.readdir(root, { withFileTypes: true });
        for (const d of dirents) {
          if (!d.isDirectory() || d.name === PACK_TEMP_DIR_NAME) continue;
          const nestedTmp = path.join(root, d.name, PACK_TEMP_DIR_NAME);
          try {
            const st = await fsp.stat(nestedTmp);
            if (st.isDirectory()) {
              await fsp.rm(nestedTmp, { recursive: true, force: true });
              removed += 1;
            }
          } catch {
            // Bỏ qua
          }
        }
      } catch {
        // Bỏ qua
      }
    }
  } catch {
    // Bỏ qua lỗi đọc danh sách ổ lúc khởi động
  }
  return removed;
}

async function resolveSafePackStagingDir(
  sourceDir: string,
  safeProj: string,
  packOutputDir?: string
): Promise<string> {
  // 1. Nếu người dùng tự chọn nơi lưu file nén => LUÔN tôn trọng (kể cả ổ SSD ngoài /Volumes/... trên macOS)
  const customDir = packOutputDir?.trim();
  if (customDir) {
    const resolvedCustom = path.resolve(customDir);
    await fsp.mkdir(resolvedCustom, { recursive: true });
    return resolvedCustom;
  }

  // 2. Windows: nếu nguồn đang nằm trên thẻ nhớ rời => không ghi file tạm lên thẻ
  if (await isOnWindowsRemovableDrive(sourceDir)) {
    const tmp = osStagingDir(safeProj);
    await fsp.mkdir(tmp, { recursive: true });
    return tmp;
  }

  // 3. Ưu tiên đặt thư mục tạm `.framebackup_pack_tmp` ngay trên CÙNG ổ với nguồn (tránh làm đầy ổ hệ thống / ổ MacBook)
  // Lưu ý trên macOS: nếu sourceDir là gốc ổ (/Volumes/MySSD) thì parentOfSource là /Volumes (chỉ đọc) => đặt bên trong sourceDir hoặc fallback
  const resolvedSource = path.resolve(sourceDir);
  const parentOfSource = path.dirname(resolvedSource);
  const canUseParent =
    Boolean(parentOfSource) &&
    parentOfSource !== resolvedSource &&
    !(process.platform === 'darwin' && parentOfSource === '/Volumes');

  if (canUseParent) {
    const sameDriveStaging = path.join(parentOfSource, PACK_TEMP_DIR_NAME, safeProj);
    try {
      await fsp.mkdir(sameDriveStaging, { recursive: true });
      return sameDriveStaging;
    } catch {
      // Fallback sang thư mục tạm OS nếu thư mục cha chỉ đọc (vd. ổ NTFS trên Mac)
    }
  }

  const fallback = osStagingDir(safeProj);
  await fsp.mkdir(fallback, { recursive: true });
  return fallback;
}

export async function packageForDrive(
  req: PackageRequest,
  onProgress: (ev: PackageProgressEvent) => void
): Promise<PackageResult> {
  const jobController = packJob.begin(req.jobId);
  const { signal } = jobController;

  const safeProj = toSafeAsciiName(req.projectName);
  const stagingDir = await resolveSafePackStagingDir(req.sourceDir, safeProj, req.packOutputDir);

  let tempListFile: string | null = null;
  let currentArchivePath: string | null = null;

  try {
    onProgress({ status: 'scanning', percent: 5, message: 'Đang phân loại Video / Ảnh để đóng gói...' });
    const hasSelection = Boolean(req.selectedFilePaths && req.selectedFilePaths.length > 0);
    const allFiles = hasSelection
      ? await scanSelectedFiles(req.sourceDir, req.selectedFilePaths!, false)
      : await scanFilesRecursive(req.sourceDir, false);
    const sourceInfo = { sourceFiles: allFiles.length, sourceBytes: allFiles.reduce((s, f) => s + f.sizeBytes, 0) };

    if (req.packMode === 'none') {
      const totalBytes = allFiles.reduce((s, f) => s + f.sizeBytes, 0);
      onProgress({ status: 'completed', percent: 100, message: 'Không nén — Up nguyên cấu trúc thư mục' });
      packJob.release(req.jobId, jobController);
      return {
        success: true,
        ...sourceInfo,
        packMode: 'none',
        archivePaths: [],
        looseFilePaths: allFiles.map((f) => f.fullPath),
        totalOutputBytes: totalBytes,
      };
    }

    if (req.packMode === 'video-raw-smart') {
      const photoOrRaw = allFiles.filter((f) => f.mediaType === 'photo' || f.mediaType === 'raw');
      const otherFiles = allFiles.filter((f) => f.mediaType !== 'photo' && f.mediaType !== 'raw');
      const archivePaths: string[] = [];

      if (photoOrRaw.length > 0) {
        const photosBytes = photoOrRaw.reduce((s, f) => s + f.sizeBytes, 0);
        await assertEnoughSpaceForArchive(stagingDir, photosBytes, false);
        const archivePath = path.join(stagingDir, `${safeProj}_Photos_Store.zip`);
        currentArchivePath = archivePath;
        await unlinkQuietly(archivePath);
        tempListFile = await writeTempListFile(
          'fb_pack',
          photoOrRaw.map((f) => f.relativePath)
        );

        onProgress({
          status: 'packing',
          percent: 15,
          message: `Đang đóng gói ${photoOrRaw.length} ảnh (Zip Store - không nén)...`,
        });

        await run7za(
          ['a', '-tzip', '-mx=0', '-scsUTF-8', '-bsp1', archivePath, `@${tempListFile}`],
          req.sourceDir,
          signal,
          (pct) => {
            onProgress({
              status: 'packing',
              percent: pct,
              message: `Đang đóng gói ${photoOrRaw.length} ảnh (Zip Store): ${pct}%`,
            });
          },
          'Đóng gói ảnh (7za)',
          archivePath
        );
        onProgress({ status: 'packing', percent: 99, message: 'Đang kiểm tra file Zip vừa tạo (7za t)...' });
        await testArchive(archivePath, req.sourceDir, signal, () => {});
        archivePaths.push(archivePath);
      }

      let totalOutputBytes = otherFiles.reduce((s, f) => s + f.sizeBytes, 0);
      for (const ap of archivePaths) {
        const st = await fsp.stat(ap);
        totalOutputBytes += st.size;
      }

      onProgress({
        status: 'completed',
        percent: 100,
        message:
          archivePaths.length > 0
            ? `Xong: ${otherFiles.length} Video lẻ + 1 file Zip Store (${photoOrRaw.length} ảnh)`
            : `Xong: ${otherFiles.length} Video lẻ (không có ảnh cần gom)`,
      });

      packJob.release(req.jobId, jobController);
      return {
        success: true,
        ...sourceInfo,
        packMode: 'video-raw-smart',
        archivePaths,
        looseFilePaths: otherFiles.map((f) => f.fullPath),
        totalOutputBytes,
      };
    }

    // 'zip-store' or '7z' for entire folder (or selected subset)
    const is7z = req.packMode === '7z';
    await assertEnoughSpaceForArchive(stagingDir, sourceInfo.sourceBytes, is7z);
    const archivePath = path.join(stagingDir, is7z ? `${safeProj}.7z` : `${safeProj}_Store.zip`);
    currentArchivePath = archivePath;
    await unlinkQuietly(archivePath);

    let targetArg = '.';
    if (hasSelection) {
      tempListFile = await writeTempListFile(
        'fb_pack',
        allFiles.map((f) => f.relativePath)
      );
      targetArg = `@${tempListFile}`;
    }

    const utf8Args = hasSelection ? ['-scsUTF-8'] : [];
    const args = is7z
      ? ['a', '-t7z', '-mx=5', ...utf8Args, '-bsp1', archivePath, targetArg]
      : ['a', '-tzip', '-mx=0', ...utf8Args, '-bsp1', archivePath, targetArg];

    onProgress({
      status: 'packing',
      percent: 10,
      message: is7z ? 'Đang nén 7z tiêu chuẩn...' : 'Đang đóng gói Zip Store toàn bộ thư mục...',
    });

    await run7za(
      args,
      req.sourceDir,
      signal,
      (pct) => {
        onProgress({
          status: 'packing',
          percent: pct,
          message: `${is7z ? 'Nén 7z' : 'Đóng gói Zip Store'}: ${pct}%`,
        });
      },
      is7z ? 'Nén 7z (7za)' : 'Đóng gói Zip Store (7za)',
      archivePath
    );

    onProgress({ status: 'packing', percent: 99, message: 'Đang kiểm tra file nén vừa tạo (7za t)...' });
    await testArchive(archivePath, req.sourceDir, signal, () => {});

    const st = await fsp.stat(archivePath);
    onProgress({
      status: 'completed',
      percent: 100,
      message: `Hoàn tất đóng gói (${path.basename(archivePath)})`,
    });

    packJob.release(req.jobId, jobController);
    return {
      success: true,
      ...sourceInfo,
      packMode: req.packMode,
      archivePaths: [archivePath],
      looseFilePaths: [],
      totalOutputBytes: st.size,
    };
  } catch (err) {
    await unlinkQuietly(currentArchivePath);
    const message = errorMessage(err);
    const isCancelled = isCancelledMessage(message);
    onProgress({
      status: isCancelled ? 'cancelled' : 'error',
      percent: 0,
      message: isCancelled ? 'Đã hủy đóng gói' : message,
    });
    packJob.release(req.jobId, jobController);
    return {
      success: false,
      packMode: req.packMode,
      archivePaths: [],
      looseFilePaths: [],
      totalOutputBytes: 0,
      error: message,
    };
  } finally {
    await unlinkQuietly(tempListFile);
  }
}
