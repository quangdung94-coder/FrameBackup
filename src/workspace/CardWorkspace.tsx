import { AlertTriangle, Check, Clock, CloudUpload, Eye, FolderOpen, Play, X, Zap } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NameDialog, PropertiesDialog, type NamePrompt } from '../components/files/FileDialogs';
import { CardColumn, type CardMode } from '../components/columns/CardColumn';
import { DriveColumn } from '../components/columns/DriveColumn';
import { GoogleDriveColumn } from '../components/columns/GoogleDriveColumn';
import { CloudDriveWarningModal, type CloudWarning } from '../components/CloudDriveWarningModal';
import { ConflictModal, type ConflictPrompt } from '../components/ConflictModal';
import { DateMismatchAlert } from '../components/DateMismatchAlert';
import { BottomPanelSplitter, CopyArrowSplitter } from '../components/layout/Splitters';
import { InfoStrip } from '../components/layout/ColumnParts';
import { PipelineBar } from '../components/PipelineBar';
import { ReportPreviewModal } from '../components/ReportPreviewModal';
import { useDropZone } from '../hooks/useDropZone';
import type { ListCommand } from '../hooks/useExplorerList';
import { useFolderNav } from '../hooks/useFolderNav';
import { useLatestRef } from '../hooks/useLatestRef';
import { buildDateGroups, countExtensions, countMismatchFiles, countSidecarXml, filterCardFiles, sumBytes } from '../lib/cardAnalysis';
import { createDemoCardFiles } from '../lib/demo';
import { DRAG_TYPES } from '../lib/dragData';
import { baseNameOf, folderCopyTarget, isDemoPath, isDriveRoot, isSameOrInside, parentDirOf, trimTrailingSeparators } from '../lib/paths';
import { openContextMenu, type PathMenuActions } from '../lib/globalMenu';
import type { ProgressStore } from '../lib/progressStore';
import {
  CANCELLED,
  detectCloudStorage,
  formatBytes,
  formatDateTime,
  parseGoogleDriveFolderId,
  statsOf,
  toShowFolderName,
  type BackupReport,
  type CardIngestRecord,
  type ConflictPolicy,
  type CopyVerifyRequest,
  type CopyVerifySummary,
  type DateFilterMode,
  type DriveInfo,
  type FileEntry,
  type MediaReportResult,
  type PackMode,
  type ShotDatesEvent,
} from '../types/framebackup';
import { resolveEffectivePackMode, runPackUploadAndReport } from './driveUploadFlow';
import { createWorkspaceMenus } from './workspaceMenus';
import type { CardTab, SharedWorkspace, WorkspaceStatus } from './shared';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

interface CardWorkspaceProps {
  tab: CardTab;
  active: boolean;
  /** Số khu vực thẻ đang mở (hiện ô "Thư mục máy" khi có từ 2 thẻ). */
  tabCount: number;
  shared: SharedWorkspace;
  progress: ProgressStore;
  /** Thẻ gợi ý cho khu vực mới (ổ rời chưa có khu vực nào dùng). */
  initialSource?: string;
  /** Thẻ vừa cắm vào máy, giao cho khu vực này (v1.4). */
  cardInsert?: { path: string; seq: number };
  onCamFolderChange: (value: string) => void;
  onStatus: (tabId: string, status: WorkspaceStatus) => void;
}

type ColumnId = 'card' | 'd1' | 'd2';
const COL_NAME: Record<ColumnId, string> = { card: 'Thẻ nhớ', d1: 'Ổ 1', d2: 'Ổ 2' };
/** Tên cột trong menu chuột phải (tiếng Anh). */
const COL_EN: Record<ColumnId, string> = { card: 'Card', d1: 'Drive 1', d2: 'Drive 2' };

interface RunOpts {
  skipStep2?: boolean;
  card?: CardIngestRecord;
  notes?: string[];
  allowPowerAction?: boolean;
  packMode?: PackMode;
  skippedOldFiles?: number;
  keptMismatchFiles?: number;
}

/** 1 khu vực làm việc cho 1 thẻ nhớ: 4 cột Thẻ ➔ Ổ 1 ➔ Ổ 2 ➔ Drive + thanh tiến trình riêng. */
/** Nơi ổ ảo anh đã bấm "Tôi hiểu" trong lần mở app này (dùng chung mọi tab thẻ). */
const cloudWarningAcked = new Set<string>();

export function CardWorkspace({ tab, active, tabCount, shared, progress, initialSource, cardInsert, onCamFolderChange, onStatus }: CardWorkspaceProps) {
  const jobId = tab.id;
  const { showToast, layout } = shared;

  const [cardPath, setCardPath] = useState('');
  const [cardFiles, setCardFiles] = useState<FileEntry[]>([]);
  const [cardScanning, setCardScanning] = useState(false);
  const [cardMode, setCardMode] = useState<CardMode>('ingest');
  const [dateFilterMode, setDateFilterMode] = useState<DateFilterMode>('all');
  const [alertDismissed, setAlertDismissed] = useState(false);
  const [quickExtFilter, setQuickExtFilter] = useState<string>('all');

  const [drive1Files, setDrive1Files] = useState<FileEntry[]>([]);
  const [drive2Files, setDrive2Files] = useState<FileEntry[]>([]);
  /** Đọc ngày chụp ngầm: đã đọc / tổng (null = xong hoặc không cần). */
  const [shotDateProgress, setShotDateProgress] = useState<{ done: number; total: number } | null>(null);
  /** "Clipboard" của app: Sao chép ở 1 cột rồi Dán ở cột khác (chép có verify). */
  const [clip, setClip] = useState<{ from: ColumnId; paths: string[] } | null>(null);
  const [namePrompt, setNamePrompt] = useState<NamePrompt | null>(null);
  const [propsPath, setPropsPath] = useState<string | null>(null);

  const [cardSelected, setCardSelected] = useState<Set<string>>(new Set());
  const [d1Selected, setD1Selected] = useState<Set<string>>(new Set());
  const [d2Selected, setD2Selected] = useState<Set<string>>(new Set());

  const [conflictPrompt, setConflictPrompt] = useState<ConflictPrompt | null>(null);
  const conflictResolverRef = useRef<((policy: ConflictPolicy | null) => void) | null>(null);

  const [isRunning, setIsRunning] = useState(false);
  const [waitingSlot, setWaitingSlot] = useState(false);
  const [watching, setWatching] = useState(false);
  const [includeDrive2, setIncludeDrive2] = useState(true);
  const [copyingCardToD1, setCopyingCardToD1] = useState(false);
  const [autoUploadAfterD1, setAutoUploadAfterD1] = useState(false);
  const autoUploadAfterD1Ref = useRef(false);
  const setAutoUploadQueued = useCallback((v: boolean) => {
    autoUploadAfterD1Ref.current = v;
    setAutoUploadAfterD1(v);
  }, []);
  const [mediaReport, setMediaReport] = useState<MediaReportResult | null>(null);
  const [backupReport, setBackupReport] = useState<BackupReport | null>(null);
  const [reportOpen, setReportOpen] = useState(false);

  const cardScanSeqRef = useRef(0);
  const watchCardRef = useRef<CardIngestRecord | undefined>(undefined);

  const showName = toShowFolderName(shared.projectName);

  // ---- Đọc thư mục ----
  const refreshDirectory = useCallback(
    async (pathStr: string, setter: (items: FileEntry[]) => void) => {
      if (!pathStr || !window.frameBackup) {
        setter([]);
        return;
      }
      try {
        setter(await window.frameBackup.listDirectory(pathStr));
      } catch (err) {
        setter([]);
        showToast(`Lỗi đọc thư mục: ${errorText(err)}`);
      }
    },
    [showToast]
  );

  // Ổ 1 / Ổ 2: duyệt kiểu Explorer (Lùi / Tiến / Lên). Thư mục đang mở = nơi chép vào. Nhớ thư mục cuối cho lần mở app sau.
  const drive1Nav = useFolderNav(shared.drive1Root, (dir) => {
    void refreshDirectory(dir, setDrive1Files);
    shared.setDrive1Root(dir);
  });
  const drive2Nav = useFolderNav(shared.drive2Root, (dir) => {
    void refreshDirectory(dir, setDrive2Files);
    shared.setDrive2Root(dir);
  });
  const drive1View = drive1Nav.path;
  const drive2View = drive2Nav.path;
  useEffect(() => {
    void refreshDirectory(drive1View, setDrive1Files);
    void refreshDirectory(drive2View, setDrive2Files);
    // Chỉ lần đầu: sau đó mỗi lần đổi thư mục đã tự đọc lại
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Giá trị mới nhất cho các callback đăng ký 1 lần (Watch, tiến trình)
  const latest = useLatestRef({ shared, drive2View, showName, tab, isRunning });

  // ---- Báo trạng thái lên thanh tab ----
  const driveOf = (p: string): DriveInfo | undefined => {
    if (!p) return undefined;
    const n = p.toLowerCase();
    return shared.drives.find((d) => n.startsWith(d.mountPath.toLowerCase()));
  };
  const cardDriveInfo = driveOf(cardPath);
  // Thẻ đã rút: trước đó thấy ổ của thẻ, giờ không còn
  const seenCardDriveRef = useRef<string | null>(null);
  if (cardDriveInfo) seenCardDriveRef.current = cardDriveInfo.mountPath.toLowerCase();
  const cardRemoved =
    Boolean(cardPath) && !isDemoPath(cardPath) && !cardDriveInfo && seenCardDriveRef.current !== null && cardPath.toLowerCase().startsWith(seenCardDriveRef.current);
  const cardLabel = isDemoPath(cardPath) ? 'Thẻ demo' : cardDriveInfo?.label ?? (cardPath ? cardPath.split(/[\\/]/).filter(Boolean).pop() ?? cardPath : '');
  useEffect(() => {
    onStatus(tab.id, {
      label: cardLabel,
      cardPath,
      running: isRunning,
      waiting: waitingSlot,
      watching,
      verdict: backupReport?.verdict,
    });
  }, [tab.id, cardLabel, cardPath, isRunning, waitingSlot, watching, backupReport, onStatus]);

  // ---- Cột 1: dữ liệu suy ra ----
  const dateGroups = useMemo(
    () => buildDateGroups(cardFiles, shared.targetDate, shared.overnightMode),
    [cardFiles, shared.targetDate, shared.overnightMode]
  );
  const hasMismatch = useMemo(() => dateGroups.some((g) => !g.isTarget), [dateGroups]);
  const showBigAlert = hasMismatch && !alertDismissed && dateFilterMode === 'all';
  const cardExtensionCounts = useMemo(() => countExtensions(cardFiles), [cardFiles]);
  const displayedCardFiles = useMemo(
    () =>
      filterCardFiles(cardFiles, {
        dateFilterMode,
        targetDate: shared.targetDate,
        overnightMode: shared.overnightMode,
        quickExtFilter,
        visibleExtensions: shared.visibleExtensions,
      }),
    [cardFiles, dateFilterMode, shared.targetDate, shared.overnightMode, quickExtFilter, shared.visibleExtensions]
  );
  const displayedFileList = useMemo(() => displayedCardFiles.filter((f) => !f.isDirectory), [displayedCardFiles]);
  const totalCardBytes = useMemo(() => sumBytes(displayedFileList), [displayedFileList]);
  const selectedCardBytes = useMemo(() => {
    if (cardSelected.size === 0) return 0;
    let s = 0;
    for (const f of cardFiles) if (cardSelected.has(f.fullPath)) s += f.sizeBytes;
    return s;
  }, [cardFiles, cardSelected]);

  const handlePickFolderRef = useRef<((col: 1 | 2 | 3) => Promise<void>) | null>(null);
  // ---- v1.4 mục 5: Ổ 1 / Ổ 2 là ổ ảo đám mây => cảnh báo to giữa màn hình (1 lần / nơi / lần mở app) ----
  const [cloudWarning, setCloudWarning] = useState<CloudWarning | null>(null);
  useEffect(() => {
    if (cloudWarning || !active) return;
    for (const [column, p] of [['Ổ 1', drive1View], ['Ổ 2', drive2View]] as const) {
      const hit = detectCloudStorage(p, shared.drives);
      const lower = p.toLowerCase();
      // So theo tiền tố: gốc có thể đổi từ "g:\\my drive" sang "g:\\" khi danh sách ổ đọc xong
      if (hit && ![...cloudWarningAcked].some((k) => lower.startsWith(k))) {
        setCloudWarning({ column, path: p, hit });
        return;
      }
    }
  }, [drive1View, drive2View, shared.drives, cloudWarning, active]);
  const acceptCloudWarning = () => {
    if (cloudWarning) cloudWarningAcked.add(cloudWarning.hit.rootKey);
    setCloudWarning(null);
  };
  const chooseOtherThanCloud = () => {
    if (!cloudWarning) return;
    cloudWarningAcked.add(cloudWarning.hit.rootKey);
    const col = cloudWarning.column === 'Ổ 1' ? 2 : 3;
    setCloudWarning(null);
    void handlePickFolderRef.current?.(col);
  };

  const d1DriveInfo = driveOf(drive1View);
  const d2DriveInfo = driveOf(drive2View);
  const d1Insufficient = Boolean(d1DriveInfo && totalCardBytes > 0 && d1DriveInfo.freeBytes < totalCardBytes);
  const d2Insufficient = Boolean(d2DriveInfo && totalCardBytes > 0 && d2DriveInfo.freeBytes < totalCardBytes);

  const drive1ViewRef = useLatestRef(drive1View);
  const drive2ViewRef = useLatestRef(drive2View);
  const refreshDrive1View = () => refreshDirectory(drive1ViewRef.current, setDrive1Files);
  const refreshDrive2View = () => refreshDirectory(drive2ViewRef.current, setDrive2Files);

  const cardNav = useFolderNav('', (dir) => {
    setCardPath(dir);
    void refreshCardSmart(dir);
  });

  const refreshCardSmart = async (pathStr: string, forceRecursive = false) => {
    const seq = ++cardScanSeqRef.current;
    if (!pathStr || !window.frameBackup) {
      setCardFiles([]);
      setCardScanning(false);
      return;
    }
    const matchedDrive = shared.drives.find((d) => d.mountPath.toLowerCase() === pathStr.toLowerCase());
    const isFixedRoot = Boolean(matchedDrive && !matchedDrive.isRemovable);
    setCardScanning(true);
    const api = window.frameBackup;
    void api.cancelShotDates?.(jobId);
    setShotDateProgress(null);
    try {
      // Hiện danh sách NGAY (ngày chụp lấy từ bộ nhớ nếu đã đọc trước đó), đọc ngày chụp còn thiếu ngầm phía sau
      const items =
        isFixedRoot && !forceRecursive
          ? await api.listDirectory(pathStr)
          : api.scanRecursiveQuick
          ? await api.scanRecursiveQuick(pathStr)
          : await api.scanRecursive(pathStr);
      if (seq !== cardScanSeqRef.current) return;
      setCardFiles(items);
      const pending = items.filter((f) => !f.isDirectory && f.dateSource === 'pending');
      if (pending.length > 0 && api.readShotDates) {
        setShotDateProgress({ done: 0, total: pending.length });
        void api.readShotDates(
          jobId,
          pending.map((f) => ({ fullPath: f.fullPath, sizeBytes: f.sizeBytes, mtimeMs: f.mtimeMs }))
        );
      }
    } catch (err) {
      if (seq === cardScanSeqRef.current) showToast(`Lỗi đọc thư mục nguồn: ${errorText(err)}`);
    } finally {
      if (seq === cardScanSeqRef.current) setCardScanning(false);
    }
  };

  const selectCardSource = (val: string) => {
    cardNav.reset(val);
    setAlertDismissed(false);
    setDateFilterMode('all');
    setQuickExtFilter('all');
    setBackupReport(null);
  };

  // Cắm lại đúng thẻ vừa rút => đọc lại danh sách
  const wasRemovedRef = useRef(false);
  useEffect(() => {
    if (wasRemovedRef.current && !cardRemoved && cardPath) void refreshCardSmart(cardPath);
    wasRemovedRef.current = cardRemoved;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardRemoved]);

  // Cắm thẻ mới khi khu vực này đang trống => tự mở thẻ
  useEffect(() => {
    if (cardInsert && !cardPath) selectCardSource(cardInsert.path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardInsert?.seq]);

  // Ngày chụp đọc ngầm về từng đợt => cập nhật danh sách thẻ
  useEffect(() => {
    const api = window.frameBackup;
    if (!api?.onShotDates) return;
    const unsub = api.onShotDates((ev: ShotDatesEvent) => {
      if (ev.key !== jobId) return;
      if (ev.items.length > 0) {
        const map = new Map(ev.items.map((it) => [it.fullPath, it]));
        setCardFiles((prev) =>
          prev.map((f) => {
            const it = map.get(f.fullPath);
            return it ? { ...f, shotTimeMs: it.shotTimeMs, dateSource: it.dateSource } : f;
          })
        );
      }
      setShotDateProgress(ev.finished ? null : { done: ev.done, total: ev.total });
    });
    return () => {
      unsub();
      void api.cancelShotDates?.(jobId);
    };
  }, [jobId]);

  // Khu vực mới: tự chọn thẻ gợi ý
  useEffect(() => {
    if (initialSource && !cardPath) selectCardSource(initialSource);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- Sự kiện tiến trình của RIÊNG khu vực này (jobId) ----
  useEffect(() => {
    const api = window.frameBackup;
    if (!api) return;
    const mine = (id?: string) => (id ?? 'main') === jobId;
    const unsubCopy = api.onCopyProgress((ev) => {
      if (!mine(ev.jobId)) return;
      progress.set(ev.stage === 'card-to-drive1' ? { step1: ev } : { step2: ev });
    });
    const unsubPack = api.onPackageProgress((ev) => {
      if (mine(ev.jobId)) progress.set({ step3: ev });
    });
    const unsubDrive = api.onDriveUploadProgress((ev) => {
      if (mine(ev.jobId)) progress.set({ step4: ev });
    });
    const unsubWatch = api.onWatchStatus((st) => {
      if (!mine(st.jobId)) return;
      progress.set({ watch: st });
      setWatching(['watching', 'receiving', 'stabilizing'].includes(st.state));
      if (st.state === 'ready') {
        if (latest.current.isRunning) {
          latest.current.shared.showToast('⚠️ Watch báo đủ file nhưng thẻ này đang chạy việc khác — bấm "Chạy ngay" khi xong.');
          return;
        }
        const notes = [
          st.incomplete
            ? `Chế độ Watch: mới thấy ${st.matchedFiles ?? 0}/${st.expectedFiles ?? 0} file của thẻ trong thư mục Ổ 1 đang canh khi bấm "Chạy ngay". Máy không tự Sleep / Shutdown.`
            : 'Ổ 1 được chép ngoài app (chế độ Watch): app so tên + dung lượng với thẻ, chưa so XXHash64 với thẻ.',
        ];
        void runAfterDrive1(st.watchDir, { card: watchCardRef.current, notes, allowPowerAction: !st.incomplete });
      }
    });
    return () => {
      unsubCopy();
      unsubPack();
      unsubDrive();
      unsubWatch();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, progress]);

  // ---- Kiểm tra trước khi chép ----
  const confirmCopyPlan = async (req: CopyVerifyRequest, routeLabel: string): Promise<CopyVerifyRequest | null> => {
    if (!window.frameBackup) return null;
    const pre = await window.frameBackup.preflightCopy(req);
    if (!pre.ok) {
      showToast(`❌ ${routeLabel}: ${pre.error ?? 'Không kiểm tra được nguồn/đích'}`);
      return null;
    }
    if (pre.totalFiles === 0) {
      showToast(`Không có file nào để chép (${routeLabel}).`);
      return null;
    }
    if (pre.freeBytes >= 0 && pre.requiredBytes > pre.freeBytes) {
      showToast(`❌ ${routeLabel}: ổ đích không đủ chỗ — cần thêm ${formatBytes(pre.requiredBytes)}, chỉ còn ${formatBytes(pre.freeBytes)}.`);
      return null;
    }
    const differing = pre.conflicts.filter((c) => !c.sameSize);
    if (differing.length === 0) return { ...req, conflictPolicy: 'keep-both' };
    const policy = await new Promise<ConflictPolicy | null>((resolve) => {
      conflictResolverRef.current = resolve;
      setConflictPrompt({ routeLabel, preflight: pre });
    });
    if (!policy) {
      showToast('Đã hủy lượt chép.');
      return null;
    }
    return { ...req, conflictPolicy: policy };
  };

  const resolveConflictPrompt = (policy: ConflictPolicy | null) => {
    setConflictPrompt(null);
    conflictResolverRef.current?.(policy);
    conflictResolverRef.current = null;
  };

  const handleCopyAftermath = async (res: CopyVerifySummary) => {
    if (!window.frameBackup) return;
    const notes: string[] = [];
    if (res.renamedFiles) notes.push(`${res.renamedFiles} file trùng tên đã lưu thành "tên (2)"`);
    if (res.skippedConflicts) notes.push(`bỏ qua ${res.skippedConflicts} file trùng tên`);
    if (res.ledgerHits) notes.push(`${res.ledgerHits} file đã verify trước đó nên không phải đọc lại`);
    if (notes.length > 0) showToast(`ℹ️ ${notes.join(', ')}.`);
    const parts = res.orphanPartFiles ?? [];
    if (parts.length > 0) {
      const ok = window.confirm(
        `Tìm thấy ${parts.length} file tạm .fbpart sót lại ở đích (do lần chép trước bị ngắt).\n` +
          'Đây là file chép dở, không dùng được. Xoá chúng để giải phóng dung lượng?'
      );
      if (ok) showToast((await window.frameBackup.deletePartFiles(parts)).message);
    }
  };

  /** Yêu cầu chép Thẻ ➔ Ổ 1: chép đúng những file đang hiện (chip lọc đuôi), hoặc những file đang chọn. */
  const buildCardCopyRequest = (destDir: string, selectedPaths: string[]): CopyVerifyRequest => ({
    jobId,
    stage: 'card-to-drive1',
    sourceDir: cardPath,
    destDir,
    targetDate: shared.targetDate,
    overnightMode: shared.overnightMode,
    dateFilterMode,
    engine: shared.copyEngine,
    selectedFilePaths: selectedPaths.length > 0 ? selectedPaths : undefined,
    allowedExtensions:
      quickExtFilter === 'all' ? undefined : quickExtFilter === 'preset' ? shared.visibleExtensions : [quickExtFilter],
    includeSidecarXml: shared.includeSidecarXml,
  });

  /** Đích là gốc ổ (J:\\) => hỏi trước, gợi ý tạo thư mục mới. true = chép tiếp. */
  const confirmDest = (dir: string, col: ColumnId): boolean => {
    if (!isDriveRoot(dir)) return true;
    const ok = window.confirm(
      `Thư mục đang mở ở ${COL_NAME[col]} là GỐC ổ (${dir}).\nChép thẳng vào gốc ổ?\n\nBấm Cancel để tạo Thư mục mới trước (chuột phải > Thư mục mới).`
    );
    if (!ok) openNewFolder(col);
    return ok;
  };

  const markCardVerified = (res: CopyVerifySummary) => {
    if (!res.success || isDemoPath(cardPath)) return;
    shared.verifiedCardRoots.add((cardDriveInfo?.mountPath ?? cardPath).toLowerCase());
  };

  const cardRecordFrom = (res: CopyVerifySummary): CardIngestRecord => ({
    files: res.totalFiles,
    bytes: res.totalBytes,
    byType: res.byType ?? statsOf([]).byType,
    at: Date.now(),
    sourceDir: cardPath,
    hashVerified: true,
  });

  const isBusy = () => {
    if (isRunning || waitingSlot) {
      showToast('Thẻ này đang có tiến trình chạy, vui lòng chờ xong hoặc bấm Dừng.');
      return true;
    }
    return false;
  };

  const keepAwake = async () => {
    await window.frameBackup?.setPreventSleep(true);
  };

  /** Chờ tới lượt (nếu bật "chạy lần lượt"), rồi đánh dấu đang chạy. Trả về hàm kết thúc. */
  // Cả chuỗi Thẻ ➔ Ổ 1 ➔ Ổ 2 ➔ Drive giữ 1 lượt xuyên suốt (không nhả giữa các bước => thẻ khác không chen vào giữa)
  const holdRef = useRef<(() => void) | null>(null);
  const releaseHold = () => {
    const h = holdRef.current;
    holdRef.current = null;
    h?.();
  };
  const beginRun = async (keepForPipeline = false): Promise<(() => void) | null> => {
    if (holdRef.current) {
      // Đã giữ lượt từ đầu chuỗi: chỉ bật cờ đang chạy
      setIsRunning(true);
      return () => setIsRunning(false);
    }
    setWaitingSlot(true);
    const release = await shared.acquireRunSlot(tab.id);
    setWaitingSlot(false);
    if (!release) {
      showToast('Đã hủy chạy thẻ này.');
      return null;
    }
    setIsRunning(true);
    if (keepForPipeline) {
      holdRef.current = release;
      return () => setIsRunning(false);
    }
    return () => {
      setIsRunning(false);
      release();
    };
  };

  // ---- Bước 2 ➔ 4 sau khi Ổ 1 đã có dữ liệu ----
  const runAfterDrive1 = async (sourceOnDrive1: string, opts: RunOpts = {}) => {
    const api = window.frameBackup;
    if (!api) return;
    const { shared: sh, drive2View: d2View, showName: show, tab: t } = latest.current;
    // Ổ 2: chép cả thư mục nguồn vào thư mục đang mở ở Ổ 2 (giống dán thư mục trong Explorer)
    const d2Dir = d2View ? folderCopyTarget(sourceOnDrive1, d2View) : '';
    const folderNameOnDisk = baseNameOf(trimTrailingSeparators(sourceOnDrive1)) || show;
    const camSub = t.camFolder.trim();
    const stagingName = camSub ? `${folderNameOnDisk}_${camSub}` : folderNameOnDisk;
    const reportProjectName = camSub ? `${folderNameOnDisk} · ${camSub}` : folderNameOnDisk;
    const end = await beginRun();
    if (!end) return;
    try {
      const notes = [...(opts.notes ?? [])];
      let drive2VerifiedNow = false;

      // Bước 2: Ổ 1 ➔ Ổ 2 (file đã verify trước đó không phải đọc lại — sổ verify)
      if (d2Dir && !opts.skipStep2) {
        const req2 = await confirmCopyPlan(
          { jobId, stage: 'drive1-to-drive2', sourceDir: sourceOnDrive1, destDir: d2Dir, engine: sh.copyEngine },
          'Ổ 1 ➔ Ổ 2'
        );
        if (!req2) return;
        const res2 = await api.startCopyVerify(req2);
        if (!res2.success) {
          if (res2.error !== CANCELLED) showToast(`❌ Lỗi Sao lưu Ổ 2: ${res2.error}`);
          return;
        }
        drive2VerifiedNow = true;
        await handleCopyAftermath(res2);
        await refreshDrive2View();
      }

      // Bước 3 & 4: Thumbnail ➔ Đóng gói ➔ Upload Google Drive ➔ Báo cáo PDF/TXT (dùng chung)
      const flow = await runPackUploadAndReport({
        jobId,
        sourceDir: sourceOnDrive1,
        reportDrive1Dir: sourceOnDrive1,
        reportDrive2Dir: d2Dir || undefined,
        stagingName,
        reportProjectName,
        camFolder: t.camFolder,
        packMode: opts.packMode ?? sh.packMode,
        shared: sh,
        progress,
        card: opts.card,
        drive2VerifiedNow,
        notes: [
          ...(opts.skippedOldFiles ? [`Date Guard: đã bỏ ${opts.skippedOldFiles} file lệch ngày quay.`] : []),
          ...(opts.keptMismatchFiles ? [`Date Guard: đã xác nhận chép cả ${opts.keptMismatchFiles} file từ máy sai ngày/giờ.`] : []),
          ...notes,
        ],
        onMediaReport: setMediaReport,
        onBackupReport: setBackupReport,
      });
      if (flow.aborted || !flow.packRes || !flow.driveInfo) return;

      await sh.reloadSystem();
      await refreshDrive1View();
      if (!flow.report) {
        showToast(
          flow.driveInfo.status === 'uploaded'
            ? `✅ Đã upload ${flow.packRes.sourceFiles ?? 0} file lên Google Drive (không tạo Report, không Sleep/Shutdown).`
            : `ℹ️ Chưa up Drive${flow.canUpload ? '' : ': hãy đăng nhập & dán link ở Cột 4'}`
        );
        if (flow.driveInfo.status === 'failed' || flow.driveInfo.status === 'cancelled') return;
        sh.finishJob(
          jobId,
          {
            projectName: reportProjectName,
            totalFiles: flow.packRes.sourceFiles ?? 0,
            totalBytes: flow.packRes.sourceBytes ?? 0,
            drive1Path: sourceOnDrive1,
            drive2BackedUp: drive2VerifiedNow,
            driveUploaded: flow.driveInfo.status === 'uploaded',
            driveWebLink: flow.webLink,
            verdict: 'ok',
          },
          false
        );
        return;
      }
      const ok = flow.report.verdict === 'ok';
      showToast(
        flow.driveInfo.status === 'uploaded'
          ? `${ok ? '✅' : '⚠️'} ${flow.report.headline} — đã up ${flow.packRes.sourceFiles ?? 0} file + báo cáo PDF lên Drive.`
          : `${ok ? '✅' : '⚠️'} ${flow.report.headline}${flow.canUpload ? '' : ' (chưa up Drive: đăng nhập & dán link ở Cột 4)'}`
      );
      if (flow.driveInfo.status === 'failed' || flow.driveInfo.status === 'cancelled') return;
      sh.finishJob(
        jobId,
        {
          projectName: reportProjectName,
          totalFiles: flow.media?.totalFiles ?? flow.packRes.sourceFiles ?? 0,
          totalBytes: flow.media?.totalBytes ?? flow.packRes.sourceBytes ?? 0,
          drive1Path: sourceOnDrive1,
          drive2BackedUp: drive2VerifiedNow || flow.report.boxes[2]?.state === 'ok',
          driveUploaded: flow.driveInfo.status === 'uploaded',
          driveWebLink: flow.webLink,
          verdict: flow.report.verdict,
        },
        (opts.allowPowerAction ?? true) && ok
      );
    } catch (err) {
      showToast(`❌ Lỗi xử lý Bước 2–4: ${errorText(err)}`);
    } finally {
      end();
    }
  };

  // ---- Nút chính: chạy cả chuỗi cho thẻ này ----
  const handleRunFullPipeline = async () => {
    try {
      await runFullPipelineInner();
    } finally {
      releaseHold();
    }
  };

  const runFullPipelineInner = async () => {
    const api = window.frameBackup;
    if (!api) {
      showToast('Hãy mở app bằng Electron (npm run dev) để chạy Copy & Verify thật.');
      return;
    }
    const d1Dir = drive1View;
    if (!d1Dir) {
      showToast('Vui lòng mở thư mục đích ở Ổ 1 (Cột 2) trước khi chạy.');
      return;
    }
    if (isBusy()) return;

    if (cardMode === 'watch') {
      await keepAwake();
      const realCard = cardPath && !isDemoPath(cardPath);
      const expectedSource = realCard
        ? cardSelected.size > 0
          ? cardFiles.filter((f) => cardSelected.has(f.fullPath))
          : displayedFileList.filter((f) => f.sizeBytes > 0)
        : [];
      watchCardRef.current =
        expectedSource.length > 0
          ? { ...statsOf(expectedSource), at: Date.now(), sourceDir: cardPath, hashVerified: false }
          : undefined;
      progress.set({ step1: null, step2: null, step3: null, step4: null });
      setBackupReport(null);
      await api.startWatch(
        d1Dir,
        20,
        expectedSource.map((f) => ({ name: f.name, sizeBytes: f.sizeBytes })),
        jobId
      );
      showToast(
        expectedSource.length > 0
          ? `👁 Đang canh "${d1Dir}" — chờ đủ ${expectedSource.length} file từ thẻ (tính cả file đã có sẵn).`
          : `👁 Đang canh "${d1Dir}" — Hãy chép file từ thẻ vào thư mục này!`
      );
      return;
    }

    if (!cardPath || isDemoPath(cardPath)) {
      showToast('Vui lòng chọn thư mục Thẻ nhớ / Nguồn thật ở Cột 1.');
      return;
    }
    if (d1Insufficient) {
      showToast('❌ Ổ 1 không đủ dung lượng trống để chứa thẻ nhớ này! Hãy dọn ổ hoặc chọn ổ khác.');
      return;
    }
    if (includeDrive2 && drive2View && d2Insufficient) {
      showToast('❌ Ổ 2 (Sao lưu) không đủ dung lượng trống! Hãy chọn ổ sao lưu khác.');
      return;
    }

    if (!confirmDest(d1Dir, 'd1')) return;
    const selectedPaths = Array.from(cardSelected);
    const req1 = await confirmCopyPlan(buildCardCopyRequest(d1Dir, selectedPaths), 'Thẻ nhớ ➔ Ổ 1');
    if (!req1) return;

    progress.set({ step1: null, step2: null, step3: null, step4: null, watch: null });
    setMediaReport(null);
    setBackupReport(null);
    const end = await beginRun(true);
    if (!end) return;
    let res1: CopyVerifySummary;
    try {
      await keepAwake();
      res1 = await api.startCopyVerify(req1);
      if (!res1.success) {
        if (res1.error !== CANCELLED) showToast(`❌ Lỗi Ingest Ổ 1: ${res1.error}`);
        return;
      }
      if (selectedPaths.length === 0) markCardVerified(res1);
      await handleCopyAftermath(res1);
      await refreshDrive1View();
      showToast(`✅ Xong Ổ 1 (${res1.verifiedFiles} file, bỏ ${res1.skippedFiles} file theo bộ lọc) — đang chạy tiếp...`);
    } catch (err) {
      showToast(`❌ Lỗi chuỗi sao lưu: ${errorText(err)}`);
      return;
    } finally {
      end();
    }
    await runAfterDrive1(d1Dir, {
      skipStep2: !includeDrive2,
      card: cardRecordFrom(res1),
      skippedOldFiles: dateFilterMode === 'target-only' ? res1.skippedFiles : 0,
      keptMismatchFiles: dateFilterMode === 'all' ? countMismatchFiles(dateGroups) : 0,
      notes: [
        ...(selectedPaths.length > 0 ? [`Chỉ chép ${selectedPaths.length} mục đang chọn trên thẻ.`] : []),
        ...(!includeDrive2 ? ['Chạy thẳng Thẻ ➔ Ổ 1 ➔ Google Drive (bỏ qua Ổ 2).'] : []),
      ],
    });
  };

  /** Up Drive / sao lưu: thư mục đang mở ở Ổ 1. */
  const resolveDrive1Source = (): string => trimTrailingSeparators(drive1View) || drive1View;

  // ---- ☁ Chỉ Up Drive: không chép thẻ, không đụng Ổ 2 ----
  const handleUploadOnly = async (overrideSelectedPaths?: string[]) => {
    const api = window.frameBackup;
    if (!api) return;
    if (!drive1View) {
      showToast('Hãy mở thư mục cần up ở Ổ 1 (Cột 2).');
      return;
    }
    if (!shared.driveAuth.signedIn || !parseGoogleDriveFolderId(shared.driveLink)) {
      showToast('Hãy đăng nhập Google Drive và dán link thư mục Drive ở Cột 4 trước.');
      return;
    }
    if (isBusy()) return;

    const source = resolveDrive1Source();
    const pathsToUse = overrideSelectedPaths ?? Array.from(d1Selected);
    const packMode = resolveEffectivePackMode(shared.uploadPack, shared.packMode);

    // Có tích chọn mục cụ thể ở Ổ 1 => CHỈ quét, trích Thumbnail, đóng gói & upload đúng các mục đó
    if (pathsToUse.length > 0) {
      const end = await beginRun();
      if (!end) return;
      progress.set({ step1: null, step2: null, step3: null, step4: null, watch: null });
      setMediaReport(null);
      setBackupReport(null);
      try {
        await keepAwake();
        const diskTarget = pathsToUse.length === 1 ? pathsToUse[0] : source;
        const folderNameOnDisk = baseNameOf(trimTrailingSeparators(diskTarget)) || showName;
        const camSub = tab.camFolder.trim();
        const stagingName = camSub ? `${folderNameOnDisk}_${camSub}` : folderNameOnDisk;
        const reportProjectName = camSub ? `${folderNameOnDisk} · ${camSub}` : folderNameOnDisk;
        const flow = await runPackUploadAndReport({
          jobId,
          sourceDir: source,
          reportDrive1Dir: diskTarget,
          stagingName,
          reportProjectName,
          camFolder: tab.camFolder,
          packMode,
          selectedFilePaths: pathsToUse,
          shared,
          progress,
          drive2VerifiedNow: false,
          notes: [
            `Upload trực tiếp ${pathsToUse.length} mục đã chọn từ Ổ 1 (${source}, ${
              packMode === 'none' ? 'không nén' : 'có nén'
            }) lên Google Drive.`,
          ],
          onMediaReport: setMediaReport,
          onBackupReport: setBackupReport,
        });
        if (flow.emptySelection) {
          showToast('Không có file nào trong các mục đang chọn ở Ổ 1 để upload.');
          return;
        }
        if (flow.aborted || !flow.driveInfo || !flow.packRes) return;
        if (flow.driveInfo.status === 'uploaded') {
          await shared.reloadSystem();
          showToast(
            flow.report
              ? `✅ Đã upload ${flow.packRes.sourceFiles ?? 0} file từ Ổ 1 (${
                  packMode === 'none' ? 'không nén' : 'có nén'
                }) + báo cáo PDF & 2 Thumbnail lên Google Drive!`
              : `✅ Đã upload ${flow.packRes.sourceFiles ?? 0} file từ Ổ 1 lên Google Drive (không tạo Report).`
          );
          const ok = !flow.report || flow.report.verdict === 'ok';
          shared.finishJob(
            jobId,
            {
              projectName: reportProjectName,
              totalFiles: flow.media?.totalFiles ?? flow.packRes.sourceFiles ?? 0,
              totalBytes: flow.media?.totalBytes ?? flow.packRes.sourceBytes ?? 0,
              drive1Path: diskTarget,
              drive2BackedUp: false,
              driveUploaded: true,
              driveWebLink: flow.webLink,
              verdict: flow.report?.verdict ?? 'ok',
            },
            Boolean(flow.report) && ok
          );
        }
      } catch (err) {
        showToast(`❌ Lỗi Upload từ Ổ 1 lên Drive: ${errorText(err)}`);
      } finally {
        end();
      }
      return;
    }

    // Không tích chọn gì => up cả thư mục đang mở ở Ổ 1
    const ledger = await api.getShowLedger(source);
    const skipNote = (at: number) => `✓ Đã verify lúc ${formatDateTime(at)} — bỏ qua`;
    progress.set({
      step1: ledger.card
        ? { jobId, stage: 'card-to-drive1', status: 'completed', currentFile: skipNote(ledger.card.at), filesCompleted: ledger.card.files, totalFiles: ledger.card.files, skippedFiles: 0, resumedFiles: 0, verifiedFiles: ledger.card.files, bytesCopied: ledger.card.bytes, totalBytes: ledger.card.bytes, percent: 100, speedMBs: 0 }
        : null,
      step2: ledger.drive2
        ? { jobId, stage: 'drive1-to-drive2', status: 'completed', currentFile: skipNote(ledger.drive2.at), filesCompleted: ledger.drive2.files, totalFiles: ledger.drive2.files, skippedFiles: 0, resumedFiles: 0, verifiedFiles: ledger.drive2.files, bytesCopied: 0, totalBytes: 0, percent: 100, speedMBs: 0 }
        : null,
      step3: null,
      step4: null,
      watch: null,
    });
    setMediaReport(null);
    setBackupReport(null);
    await keepAwake();
    await runAfterDrive1(source, {
      skipStep2: true,
      packMode,
      notes: [`Chạy "Ổ 1 ➔ Drive" từ ${source} (${packMode === 'none' ? 'không nén' : 'có nén'}), không chép lại Ổ 2.`],
    });
  };

  // ---- ☁ Upload từ Ổ 2 lên Google Drive (nút dọc tím, kéo thả, chuột phải) ----
  const handleUploadFromDrive2 = async (overrideSelectedPaths?: string[]) => {
    const api = window.frameBackup;
    if (!api) return;
    if (!drive2View) {
      showToast('Hãy mở thư mục cần up ở Ổ 2 (Cột 3).');
      return;
    }
    const folderId = parseGoogleDriveFolderId(shared.driveLink);
    if (!shared.driveAuth.signedIn || !folderId) {
      showToast('Hãy đăng nhập Google Drive và dán link thư mục Drive ở Cột 4 trước.');
      return;
    }
    if (isBusy()) return;

    const pathsToUse = overrideSelectedPaths ?? Array.from(d2Selected);
    const packMode = resolveEffectivePackMode(shared.uploadPack, shared.packMode);
    const baseRoot = trimTrailingSeparators(drive2View) || drive2View;

    // Không chọn mục lẻ => up cả thư mục đang mở ở Ổ 2 (kèm Thumbnail + Nén/Không nén + Báo cáo PDF)
    if (pathsToUse.length === 0) {
      progress.set({ step1: null, step2: null, step3: null, step4: null, watch: null });
      setMediaReport(null);
      setBackupReport(null);
      await keepAwake();
      await runAfterDrive1(baseRoot, {
        skipStep2: true,
        packMode,
        notes: [`Upload thẳng từ Ổ 2 (${baseRoot}, ${packMode === 'none' ? 'không nén' : 'có nén'}) lên Google Drive.`],
      });
      return;
    }

    // Có chọn mục cụ thể ở Ổ 2 => dùng chung luồng Thumbnail + Đóng gói + Upload + Báo cáo PDF/TXT
    const end = await beginRun();
    if (!end) return;
    progress.set({ step3: null, step4: null });
    setMediaReport(null);
    setBackupReport(null);
    try {
      await keepAwake();
      const stagingName = tab.camFolder.trim() ? `${showName}_${tab.camFolder.trim()}` : showName;
      const flow = await runPackUploadAndReport({
        jobId,
        sourceDir: baseRoot,
        reportDrive1Dir: drive1View || baseRoot,
        reportDrive2Dir: baseRoot,
        stagingName,
        camFolder: tab.camFolder,
        packMode,
        selectedFilePaths: pathsToUse,
        shared,
        progress,
        drive2VerifiedNow: false,
        notes: [
          `Upload trực tiếp ${pathsToUse.length} mục đã chọn từ Ổ 2 (${baseRoot}, ${
            packMode === 'none' ? 'không nén' : 'có nén'
          }) lên Google Drive.`,
        ],
        onMediaReport: setMediaReport,
        onBackupReport: setBackupReport,
      });
      if (flow.emptySelection) {
        showToast('Không có file nào trong các mục đang chọn ở Ổ 2 để upload.');
        return;
      }
      if (flow.aborted || !flow.driveInfo || !flow.packRes) return;
      if (flow.driveInfo.status === 'uploaded') {
        await shared.reloadSystem();
        showToast(
          `✅ Đã upload ${flow.packRes.sourceFiles ?? 0} file từ Ổ 2 (${
            packMode === 'none' ? 'không nén' : 'có nén'
          }) + báo cáo PDF & 2 Thumbnail lên Google Drive!`
        );
      }
    } catch (err) {
      showToast(`❌ Lỗi Upload từ Ổ 2 lên Drive: ${errorText(err)}`);
    } finally {
      end();
    }
  };

  // ---- Chép lẻ: Thẻ ➔ Ổ 1, Ổ 1 ➔ Ổ 2 (nút ➔, kéo thả, chuột phải) ----
  const handleCopyCardToDrive1Only = async (overrideSelectedPaths?: string[]) => {
    const api = window.frameBackup;
    if (!api || isBusy()) return;
    if (!cardPath || isDemoPath(cardPath)) {
      showToast('Hãy chọn thư mục Thẻ nhớ / Nguồn thật ở Cột 1.');
      return;
    }
    const d1Dir = drive1View;
    if (!d1Dir) {
      showToast('Hãy mở thư mục đích ở Ổ 1 (Cột 2) trước khi copy.');
      return;
    }
    if (!confirmDest(d1Dir, 'd1')) return;
    const pathsToUse = overrideSelectedPaths ?? Array.from(cardSelected);
    const req1 = await confirmCopyPlan(buildCardCopyRequest(d1Dir, pathsToUse), 'Thẻ nhớ ➔ Ổ 1');
    if (!req1) return;
    progress.set({ step1: null });
    const end = await beginRun();
    if (!end) return;
    let shouldChainUpload = false;
    let res1Summary: CopyVerifySummary | null = null;
    setCopyingCardToD1(true);
    setAutoUploadQueued(false);
    try {
      await keepAwake();
      const res1 = await api.startCopyVerify(req1);
      if (res1.success) {
        if (pathsToUse.length === 0) markCardVerified(res1);
        await handleCopyAftermath(res1);
        await refreshDrive1View();
        await shared.reloadSystem();
        if (autoUploadAfterD1Ref.current) {
          shouldChainUpload = true;
          res1Summary = res1;
          showToast(`✅ Xong Ổ 1 (${res1.verifiedFiles} file) — đang tự động Up thẳng lên Google Drive (bỏ qua Ổ 2)...`);
        } else {
          showToast(`✅ Đã copy & Verify ${res1.verifiedFiles} file sang Ổ 1 (${d1Dir})!`);
        }
      } else if (res1.error !== CANCELLED) {
        showToast(`❌ Lỗi copy sang Ổ 1: ${res1.error}`);
      }
    } finally {
      setCopyingCardToD1(false);
      setAutoUploadQueued(false);
      end();
    }
    if (shouldChainUpload && res1Summary) {
      const sh = latest.current.shared;
      if (!sh.driveAuth.signedIn || !parseGoogleDriveFolderId(sh.driveLink)) {
        showToast('⚠️ Chưa đăng nhập Google Drive hoặc thiếu link thư mục ở Cột 4 — đã bỏ qua tự động Up Drive.');
        return;
      }
      const packMode = resolveEffectivePackMode(sh.uploadPack, sh.packMode);
      await runAfterDrive1(d1Dir, {
        skipStep2: true,
        packMode,
        card: cardRecordFrom(res1Summary),
        skippedOldFiles: dateFilterMode === 'target-only' ? res1Summary.skippedFiles : 0,
        keptMismatchFiles: dateFilterMode === 'all' ? countMismatchFiles(dateGroups) : 0,
        notes: [
          ...(pathsToUse.length > 0 ? [`Chỉ chép ${pathsToUse.length} mục đang chọn trên thẻ.`] : []),
          `Tự động Up thẳng Google Drive sau khi chép xong Thẻ ➔ Ổ 1 (${packMode === 'none' ? 'không nén' : 'có nén'}), bỏ qua Ổ 2.`,
        ],
      });
    }
  };

  const handleToggleAutoUploadAfterD1 = () => {
    if (!autoUploadAfterD1Ref.current) {
      if (!shared.driveAuth.signedIn || !parseGoogleDriveFolderId(shared.driveLink)) {
        showToast('Hãy đăng nhập Google Drive và dán link thư mục ở Cột 4 trước khi bật tự Up Drive.');
        return;
      }
      setAutoUploadQueued(true);
      showToast('⏳ Đã hẹn: chép xong Ổ 1 sẽ tự động Up thẳng lên Google Drive (bỏ qua Ổ 2).');
    } else {
      setAutoUploadQueued(false);
      showToast('Đã hủy hẹn tự động Up Drive sau khi chép xong Ổ 1.');
    }
  };

  /**
   * Chép giữa 2 ổ (verify XXHash64, có sổ verify). Có `paths`: chép các mục đó (từ thư mục chứa chúng) vào `destDir`.
   * Không có: chép cả thư mục `sourceDir` vào `destDir` (thành destDir\\<tên thư mục>).
   */
  const copyDriveToDrive = async (sourceDir: string, destView: string, paths: string[], to: 'd1' | 'd2') => {
    const api = window.frameBackup;
    if (!api || isBusy()) return;
    const from = to === 'd2' ? 'Ổ 1' : 'Ổ 2';
    if (!sourceDir || !destView) {
      showToast(`Hãy mở thư mục ở cả ${from} và ${COL_NAME[to]}.`);
      return;
    }
    if (!confirmDest(destView, to)) return;
    const src = trimTrailingSeparators(sourceDir) || sourceDir;
    const destDir = paths.length > 0 ? destView : folderCopyTarget(src, destView);
    if (paths.length === 0 && src.toLowerCase() === (trimTrailingSeparators(destDir) || destDir).toLowerCase()) {
      showToast('Nguồn và đích là cùng 1 thư mục.');
      return;
    }
    const route = `${from} ➔ ${COL_NAME[to]}`;
    const req2 = await confirmCopyPlan(
      {
        jobId,
        stage: 'drive1-to-drive2',
        sourceDir: src,
        destDir,
        engine: shared.copyEngine,
        selectedFilePaths: paths.length > 0 ? paths : undefined,
      },
      route
    );
    if (!req2) return;
    progress.set({ step2: null });
    const end = await beginRun();
    if (!end) return;
    try {
      await keepAwake();
      const res2 = await api.startCopyVerify(req2);
      if (res2.success) {
        await handleCopyAftermath(res2);
        await (to === 'd2' ? refreshDrive2View() : refreshDrive1View());
        await shared.reloadSystem();
        showToast(`✅ Đã chép & Verify ${res2.verifiedFiles} file (${route}) vào ${destDir}`);
      } else if (res2.error !== CANCELLED) {
        showToast(`❌ Lỗi chép ${route}: ${res2.error}`);
      }
    } finally {
      end();
    }
  };

  const handleCopyDrive1ToDrive2Only = async (overrideSelectedPaths?: string[]) => {
    const pathsToUse = overrideSelectedPaths ?? Array.from(d1Selected);
    const src = pathsToUse.length > 0 ? parentDirOf(pathsToUse[0]) : resolveDrive1Source();
    await copyDriveToDrive(src, drive2View, pathsToUse, 'd2');
  };

  // ---- Sao chép / Dán giữa các cột (Ctrl+C / Ctrl+V / chuột phải) ----
  const copyToClip = (from: ColumnId, paths: string[]) => {
    if (paths.length === 0) return;
    setClip({ from, paths });
    showToast(`📋 Đã sao chép ${paths.length} mục ở ${COL_NAME[from]} — mở cột đích, chuột phải > Dán (Ctrl+V).`);
  };
  const pasteLabel = (to: ColumnId): { label: string; disabled: boolean } => {
    if (!clip) return { label: 'Paste', disabled: true };
    const ok = (clip.from === 'card' && to === 'd1') || (clip.from === 'd1' && to === 'd2') || (clip.from === 'd2' && to === 'd1');
    return { label: `Paste ${clip.paths.length} item${clip.paths.length > 1 ? 's' : ''} from ${COL_EN[clip.from]} (verify)`, disabled: !ok || busy };
  };
  const pasteInto = (to: ColumnId) => {
    if (!clip) {
      showToast('Chưa sao chép mục nào (chọn file rồi Ctrl+C hoặc chuột phải > Sao chép).');
      return;
    }
    const { from, paths } = clip;
    if (from === 'card' && to === 'd1') void handleCopyCardToDrive1Only(paths);
    else if (from === 'd1' && to === 'd2') void copyDriveToDrive(parentDirOf(paths[0]), drive2View, paths, 'd2');
    else if (from === 'd2' && to === 'd1') void copyDriveToDrive(parentDirOf(paths[0]), drive1View, paths, 'd1');
    else if (from === to) showToast('Không dán vào chính cột đã sao chép (app không chép trùng trong cùng thư mục).');
    else if (to === 'card') showToast('Không dán vào Thẻ nhớ — thẻ chỉ là nguồn, app không ghi lên thẻ.');
    else showToast('Thẻ nhớ chỉ chép sang Ổ 1 (Ổ 2 là bản sao lưu của Ổ 1).');
  };

  // ---- Thư mục mới / Đổi tên / Thuộc tính ----
  const colDir = (col: ColumnId) => (col === 'card' ? cardPath : col === 'd1' ? drive1View : drive2View);
  const refreshCol = (col: ColumnId) =>
    col === 'card' ? refreshCardSmart(cardPath) : col === 'd1' ? refreshDrive1View() : refreshDrive2View();
  function openNewFolder(col: ColumnId, parentOverride?: string) {
    const parent = parentOverride ?? colDir(col);
    if (col === 'card') {
      showToast('App không ghi lên thẻ nhớ (thẻ chỉ là nguồn) — tạo thư mục ở Ổ 1 hoặc Ổ 2.');
      return;
    }
    if (!parent || isDemoPath(parent) || !window.frameBackup?.createFolder) {
      showToast('Hãy mở 1 thư mục trước.');
      return;
    }
    setNamePrompt({
      title: `Thư mục mới trong ${COL_NAME[col]}`,
      label: parent,
      initial: showName || 'Thư mục mới',
      confirmLabel: 'Tạo',
      onSubmit: async (name) => {
        const r = await window.frameBackup!.createFolder(parent, name);
        if (!r.ok) return r.message;
        showToast(`📁 ${r.message}`);
        await refreshCol(col);
        return null;
      },
    });
  }
  const openRenamePath = (col: ColumnId, fullPath: string) => {
    if (col === 'card' || isDemoPath(fullPath) || !window.frameBackup?.renamePath) return;
    const oldName = baseNameOf(trimTrailingSeparators(fullPath)) ?? fullPath;
    setNamePrompt({
      title: 'Đổi tên',
      label: fullPath,
      initial: oldName,
      confirmLabel: 'Đổi tên',
      onSubmit: async (name) => {
        const r = await window.frameBackup!.renamePath(fullPath, name);
        if (!r.ok) return r.message;
        showToast(r.message);
        // Đang mở chính thư mục đó (hoặc bên trong) => đi theo tên mới
        const nav = col === 'd1' ? drive1Nav : drive2Nav;
        const old = trimTrailingSeparators(fullPath);
        if (r.path && isSameOrInside(nav.path, old)) nav.reset(r.path + nav.path.slice(old.length));
        else await refreshCol(col);
        return null;
      },
    });
  };
  const openRename = (col: ColumnId, file: FileEntry) => openRenamePath(col, file.fullPath);
  const openProperties = (fullPath: string) => {
    if (!fullPath || isDemoPath(fullPath)) return;
    setPropsPath(fullPath);
  };

  const commandFor =
    (col: ColumnId) =>
    (cmd: ListCommand, targets: string[], focused: FileEntry | null) => {
      if (cmd === 'copy') copyToClip(col, targets);
      else if (cmd === 'paste') pasteInto(col);
      else if (cmd === 'newFolder') openNewFolder(col);
      else if (cmd === 'rename' && focused && col !== 'card') openRename(col, focused);
      else if (cmd === 'properties') openProperties(focused?.fullPath ?? colDir(col));
    };

  // Chuột phải trên ổ đĩa / cây thư mục / thanh địa chỉ của từng cột
  const pathActionsFor = (col: ColumnId): PathMenuActions => ({
    open: (p) => (col === 'card' ? cardNav.go(p) : col === 'd1' ? drive1Nav.go(p) : drive2Nav.go(p)),
    reveal: (p) => void window.frameBackup?.openPath(p),
    newFolderIn: col === 'card' ? undefined : (parent) => openNewFolder(col, parent),
    rename: col === 'card' ? undefined : (p) => openRenamePath(col, p),
    properties: openProperties,
    eject: (mount) => {
      if (cardPath && cardPath.toLowerCase().startsWith(mount.toLowerCase())) void handleSafeEject();
      else void window.frameBackup?.safeEject(mount).then((r) => showToast(r.message));
    },
    refresh: () => void refreshCol(col),
  });

  const handleCancel = async () => {
    const api = window.frameBackup;
    if (!api) return;
    setAutoUploadQueued(false);
    await api.cancelCopy(jobId);
    await api.cancelPackaging(jobId);
    await api.cancelDriveUpload(jobId);
    await api.stopWatch(jobId);
    progress.set({ watch: null });
    setWatching(false);
    showToast('Đã dừng chuỗi sao lưu của thẻ này.');
  };

  const handleSafeEject = async () => {
    const api = window.frameBackup;
    if (!api || !cardPath) return;
    if (isRunning || watching) {
      showToast('⛔ Đang chép / Watch — không Eject thẻ lúc này. Bấm Dừng hoặc chờ xong.');
      return;
    }
    const cardRoot = (cardDriveInfo?.mountPath ?? cardPath).toLowerCase();
    if (!shared.verifiedCardRoots.has(cardRoot)) {
      const ok = window.confirm(
        'Thẻ này CHƯA được chép & verify xong trong phiên làm việc này.\nVẫn Eject thẻ? (Chỉ format thẻ sau khi đã chắc chắn có bản sao.)'
      );
      if (!ok) return;
    }
    const res = await api.safeEject(cardPath);
    showToast(res.message);
    if (res.ok) {
      setCardPath('');
      setCardFiles([]);
      await shared.reloadSystem();
    }
  };

  const handleLoadDemoMismatch = () => {
    setCardPath('DEMO_SD_CARD (Dữ liệu mô phỏng)');
    setCardFiles(createDemoCardFiles(shared.targetDate));
    setDateFilterMode('all');
    setAlertDismissed(false);
  };

  handlePickFolderRef.current = (col) => handlePickFolder(col);
  const handlePickFolder = async (col: 1 | 2 | 3) => {
    const api = window.frameBackup;
    if (!api) {
      showToast('Chức năng chọn thư mục hệ thống hoạt động khi chạy bằng Electron (npm run dev).');
      return;
    }
    const titles = {
      1: 'Chọn Thẻ nhớ / Thư mục Nguồn (Cột 1)',
      2: 'Chọn thư mục đích Ổ 1 — Làm việc (app chép thẳng vào thư mục này)',
      3: 'Chọn thư mục đích Ổ 2 — Sao lưu (app chép thẳng vào thư mục này)',
    };
    const picked = await api.pickDirectory(titles[col]);
    if (!picked) return;
    if (col === 1) selectCardSource(picked);
    else if (col === 2) drive1Nav.go(picked);
    else drive2Nav.go(picked);
  };

  // Kéo & thả: Thẻ -> Ổ 1, Ổ 1 -> Ổ 2, Ổ 2 -> Drive
  const drive1Drop = useDropZone(DRAG_TYPES.cardFiles, (paths) => void handleCopyCardToDrive1Only(paths));
  const drive2Drop = useDropZone(DRAG_TYPES.drive1Files, (paths) => void handleCopyDrive1ToDrive2Only(paths));
  const driveDrop = useDropZone(DRAG_TYPES.drive2Files, (paths) => void handleUploadFromDrive2(paths));

  // ---- Menu chuột phải / mở file ----
  const busy = isRunning || waitingSlot;
  const { cardMenuActions, drive1MenuActions, drive2MenuActions, buildDriveColumnMenu } = createWorkspaceMenus({
    busy,
    cardPath,
    drive1View,
    drive2View,
    d1SelectedCount: d1Selected.size,
    d2SelectedCount: d2Selected.size,
    shared,
    navigateCard: cardNav.go,
    navigateDrive1: drive1Nav.go,
    navigateDrive2: drive2Nav.go,
    refreshCardSmart,
    refreshDrive1View,
    refreshDrive2View,
    onCopyCardToDrive1: (paths) => void handleCopyCardToDrive1Only(paths),
    onCopyDrive1ToDrive2: (paths) => void handleCopyDrive1ToDrive2Only(paths),
    onUploadFromDrive2: (paths) => void handleUploadFromDrive2(paths),
    onUploadOnly: () => void handleUploadOnly(),
    copyToClip,
    pasteLabel,
    pasteInto,
    openNewFolder,
    openRename,
    openProperties,
  });

  const copyCount = cardSelected.size > 0 ? cardSelected.size : displayedFileList.length;
  const copyBytes = cardSelected.size > 0 ? selectedCardBytes : totalCardBytes;
  const multiCard = tabCount > 1;
  const copySet = useMemo(
    () => (cardSelected.size > 0 ? cardFiles.filter((f) => cardSelected.has(f.fullPath)) : displayedFileList),
    [cardSelected, cardFiles, displayedFileList]
  );
  const xmlExtra = useMemo(
    () => (shared.includeSidecarXml ? countSidecarXml(copySet, cardFiles) : 0),
    [shared.includeSidecarXml, copySet, cardFiles]
  );
  const d2Target = drive2View ? (d1Selected.size > 0 ? drive2View : folderCopyTarget(drive1View, drive2View)) : '';

  return (
    <div className={active ? 'flex-1 min-h-0 flex flex-col' : 'hidden'}>
      {/* Thanh hành động của thẻ này */}
      <div className="bg-[#17171c] border-b border-[#2b2b34] px-4 py-2 flex items-center gap-2.5 flex-wrap shrink-0">
        {(multiCard || tab.camFolder) && (
          <div className="h-9 flex items-center gap-2 bg-[#101013] border border-[#32323d] px-3 rounded-lg">
            <span className="text-xs text-zinc-400 font-medium">Tên máy (Drive):</span>
            <input
              value={tab.camFolder}
              disabled={busy}
              onChange={(e) => onCamFolderChange(e.target.value.replace(/[<>:"/\\|?*]/g, ''))}
              placeholder="(giữ nguyên tên thư mục)"
              className="bg-transparent text-[13px] text-zinc-100 outline-none w-44 font-semibold disabled:opacity-60"
              title="Tên thư mục con tùy chọn trên Google Drive (vd. Cam A). Để trống = giữ nguyên tên thư mục đang có trên ổ cứng."
            />
          </div>
        )}
        <div className="text-[11.5px] text-zinc-400 min-w-0 truncate max-w-[420px]" title={drive1View}>
          Chép vào ➔ <span className="text-zinc-200 font-medium">{drive1View || '(chưa mở thư mục Ổ 1)'}</span>
          {drive1View && isDriveRoot(drive1View) && <span className="text-amber-300"> ⚠ gốc ổ</span>}
        </div>
        <button
          onClick={handleLoadDemoMismatch}
          className="h-8 inline-flex items-center gap-1.5 px-2.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 border border-red-500/35 text-red-200 text-[11.5px] font-semibold transition"
        >
          <AlertTriangle className="w-3.5 h-3.5" /> Test Lệch ngày
        </button>

        <span className="flex-1" />

        {/* 1. Chế độ nén khi Upload Drive + Nơi lưu file nén + Xóa sau khi up */}
        <div
          className="h-10 inline-flex items-center rounded-lg overflow-hidden border border-[#3a3a46] bg-[#14141a] text-xs"
          title="Chọn chế độ đóng gói khi bấm Ổ 1 ➔ Drive hoặc Up lên Drive"
        >
          <span className="px-2.5 text-zinc-400 font-semibold border-r border-[#2b2b34] h-full inline-flex items-center">
            Up Drive:
          </span>
          {(['pack', 'none'] as const).map((v) => (
            <button
              key={v}
              onClick={() => shared.setUploadPack(v)}
              className={`h-full px-3 font-bold transition ${
                shared.uploadPack === v
                  ? 'bg-purple-600/45 text-white'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-white/5'
              }`}
              title={
                v === 'pack'
                  ? `Có nén: đóng gói theo kiểu ở thanh trên (${shared.packMode === 'none' ? 'Video lẻ | Ảnh: Zip Store' : shared.packMode})`
                  : 'Không nén: upload nguyên file gốc, giữ nguyên thư mục'
              }
            >
              {v === 'pack' ? 'Có nén' : 'Không nén'}
            </button>
          ))}
        </div>

        {shared.uploadPack === 'pack' && shared.packMode !== 'none' && (
          <div className="h-10 inline-flex items-center gap-1.5 rounded-lg border border-[#3a3a46] bg-[#14141a] px-2.5 text-xs">
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                const picked = await window.frameBackup?.pickDirectory('Chọn thư mục lưu file nén (.zip / .7z)');
                if (picked) shared.setPackOutputDir(picked);
              }}
              className="inline-flex items-center gap-1.5 text-zinc-200 hover:text-white font-semibold disabled:opacity-50"
              title={shared.packOutputDir ? `Nơi lưu file nén: ${shared.packOutputDir}` : 'Chọn nơi lưu file nén (mặc định: thư mục tạm cạnh nguồn)'}
            >
              <FolderOpen className="w-3.5 h-3.5 text-purple-400" />
              <span className="max-w-[130px] truncate">
                {shared.packOutputDir ? baseNameOf(trimTrailingSeparators(shared.packOutputDir)) ?? shared.packOutputDir : 'Lưu nén: Tạm'}
              </span>
            </button>
            {shared.packOutputDir && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => shared.setPackOutputDir('')}
                  className="text-zinc-400 hover:text-red-300 p-0.5"
                  title="Đặt lại về thư mục tạm mặc định"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
                <label
                  className="inline-flex items-center gap-1 pl-1.5 border-l border-[#2b2b34] text-zinc-300 cursor-pointer select-none"
                  title="Bật = upload lên Drive xong tự xóa file nén; Tắt = giữ lại file nén ở thư mục đã chọn"
                >
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={shared.deletePackAfterUpload}
                    onChange={(e) => shared.setDeletePackAfterUpload(e.target.checked)}
                    className="accent-purple-500 w-3.5 h-3.5"
                  />
                  <span>Xóa nén sau up</span>
                </label>
              </>
            )}
          </div>
        )}

        {/* 2. Chỉ Upload từ Ổ 1 lên Drive (bỏ qua Thẻ & Ổ 2) — hoặc hẹn tự Up khi đang chép Thẻ ➔ Ổ 1 */}
        {copyingCardToD1 ? (
          <button
            onClick={handleToggleAutoUploadAfterD1}
            className={`h-10 inline-flex items-center gap-2 px-4 rounded-lg border font-bold text-sm shadow-lg transition ${
              autoUploadAfterD1
                ? 'bg-emerald-600 hover:bg-emerald-500 border-emerald-400/70 text-white shadow-emerald-950/50'
                : 'bg-amber-500/20 hover:bg-amber-500/30 border-amber-400/70 text-amber-200 shadow-amber-950/30'
            }`}
            title={
              autoUploadAfterD1
                ? 'Đang hẹn: chép xong Ổ 1 sẽ tự động Up thẳng lên Google Drive (bỏ qua Ổ 2). Bấm lại để hủy hẹn.'
                : 'Bấm để hẹn: chép xong Ổ 1 sẽ tự động đóng gói & Up thẳng lên Google Drive (bỏ qua Ổ 2).'
            }
          >
            {autoUploadAfterD1 ? (
              <>
                <Check className="w-4 h-4" /> Chờ xong Ổ 1 ➔ Up Drive
              </>
            ) : (
              <>
                <Clock className="w-4 h-4" /> Xong Ổ 1 tự Up Drive
              </>
            )}
          </button>
        ) : (
          <button
            disabled={busy}
            onClick={() => void handleUploadOnly()}
            className="h-10 inline-flex items-center gap-2 px-4 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-50 border border-purple-400/60 text-white font-bold text-sm shadow-lg shadow-purple-950/40 transition"
            title={
              d1Selected.size > 0
                ? `Chỉ upload đúng ${d1Selected.size} mục đang tích chọn ở Ổ 1 lên Google Drive (KHÔNG chép Thẻ, KHÔNG qua Ổ 2). Có tạo Báo cáo PDF + 2 Thumbnail.`
                : `Upload cả thư mục đang mở ở Ổ 1 (${drive1View || 'chưa chọn'}) lên Google Drive (KHÔNG chép Thẻ, KHÔNG qua Ổ 2). Có tạo Báo cáo PDF + 2 Thumbnail.`
            }
          >
            <CloudUpload className="w-4 h-4" /> {d1Selected.size > 0 ? `Ổ 1 ➔ Drive (${d1Selected.size} mục)` : 'Ổ 1 ➔ Drive'}
          </button>
        )}

        {/* 3. Chạy tự động toàn bộ chuỗi (có thể bật/tắt Qua Ổ 2 để chạy 1-click Thẻ ➔ Ổ 1 ➔ Drive) */}
        {watching ? (
          <button
            onClick={() => window.frameBackup?.triggerWatchNow(jobId)}
            className="h-10 inline-flex items-center gap-2 px-5 rounded-lg bg-amber-500 hover:bg-amber-400 text-amber-950 font-extrabold text-sm transition shadow-lg shadow-amber-950/40"
          >
            <Zap className="w-4 h-4 fill-current" />
            ĐÃ CHÉP XONG — CHẠY NGAY
          </button>
        ) : (
          <div className="inline-flex items-center gap-1.5">
            {cardMode !== 'watch' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setIncludeDrive2((v) => !v)}
                className={`h-10 inline-flex items-center gap-1.5 px-3 rounded-lg border text-xs font-bold transition disabled:opacity-50 ${
                  includeDrive2
                    ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-200 hover:bg-emerald-500/25'
                    : 'bg-[#23232c] border-[#3e3e4b] text-zinc-400 hover:text-zinc-200'
                }`}
                title={
                  includeDrive2
                    ? 'Đang bật: Thẻ ➔ Ổ 1 ➔ Ổ 2 ➔ Drive. Bấm để tắt Ổ 2 (chạy thẳng Thẻ ➔ Ổ 1 ➔ Drive).'
                    : 'Đang tắt Ổ 2: chạy 1-click thẳng Thẻ ➔ Ổ 1 ➔ Drive. Bấm để bật lại Ổ 2.'
                }
              >
                <span className={`w-2 h-2 rounded-full ${includeDrive2 ? 'bg-emerald-400' : 'bg-zinc-500'}`} />
                Qua Ổ 2
              </button>
            )}
            <button
              disabled={busy}
              onClick={() => void handleRunFullPipeline()}
              title={
                includeDrive2
                  ? 'Chạy tự động trọn gói cả 4 cột: Thẻ nhớ ➔ Ổ 1 ➔ Ổ 2 ➔ Google Drive'
                  : 'Chạy 1-click thẳng từ Thẻ nhớ ➔ Ổ 1 ➔ Google Drive (bỏ qua Ổ 2)'
              }
              className="h-10 inline-flex items-center gap-2 px-5 rounded-lg bg-gradient-to-r from-blue-600 to-blue-700 hover:brightness-110 disabled:opacity-50 border border-blue-400/70 text-white font-bold text-sm shadow-lg shadow-blue-950/60 transition"
            >
              {cardMode === 'watch' ? <Eye className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
              {waitingSlot
                ? 'ĐANG CHỜ LƯỢT...'
                : isRunning
                ? 'ĐANG SAO LƯU...'
                : cardMode === 'watch'
                ? 'BẮT ĐẦU CANH Ổ 1'
                : !includeDrive2
                ? 'CHẠY (Thẻ ➔ Ổ 1 ➔ Drive)'
                : multiCard
                ? 'CHẠY CẢ CHUỖI THẺ NÀY'
                : 'CHẠY CẢ CHUỖI (1➔2➔3➔4)'}
            </button>
          </div>
        )}
      </div>

      <DateMismatchAlert
        visible={showBigAlert}
        sourceLabel={cardPath || 'THẺ NHỚ'}
        targetDate={shared.targetDate}
        groups={dateGroups}
        onSelectDateChip={(dateKey) => {
          shared.setTargetDate(dateKey);
          setDateFilterMode('target-only');
          showToast(`Đã chọn lọc riêng ngày ${dateKey}`);
        }}
        onFilterTargetOnly={() => setDateFilterMode('target-only')}
        onSplitByDate={() => {
          setDateFilterMode('split');
          setAlertDismissed(true);
        }}
        onIgnoreAndCopyAll={() => setAlertDismissed(true)}
        onDismiss={() => setAlertDismissed(true)}
      />

      <div ref={active ? layout.workspaceRef : undefined} className="flex-1 flex min-h-0 p-2.5 gap-0">
        <CardColumn
          style={layout.columnStyle(1)}
          expanded={layout.expandedCol === 1}
          onToggleExpand={() => layout.toggleExpandCol(1)}
          alertBorder={showBigAlert}
          cardPath={cardPath}
          drives={shared.drives}
          driveInfo={cardDriveInfo}
          cardMode={cardMode}
          onToggleCardMode={() => setCardMode(cardMode === 'ingest' ? 'watch' : 'ingest')}
          dateFilterMode={dateFilterMode}
          allFilesCount={cardFiles.filter((f) => !f.isDirectory).length}
          displayedFiles={displayedCardFiles}
          extensionCounts={cardExtensionCounts}
          quickExtFilter={quickExtFilter}
          onQuickExtFilter={setQuickExtFilter}
          scanning={cardScanning}
          cardRemoved={cardRemoved}
          shotDateProgress={shotDateProgress}
          nav={cardNav}
          includeSidecarXml={shared.includeSidecarXml}
          onIncludeSidecarXml={shared.setIncludeSidecarXml}
          onRefresh={() => cardPath && !isDemoPath(cardPath) && void refreshCardSmart(cardPath)}
          onCommand={commandFor('card')}
          pathActions={pathActionsFor('card')}
          onSelectedChange={setCardSelected}
          totalBytes={totalCardBytes}
          targetDate={shared.targetDate}
          overnightMode={shared.overnightMode}
          onEject={handleSafeEject}
          onSelectSource={selectCardSource}
          onPickFolder={() => handlePickFolder(1)}
          menuActions={cardMenuActions}
        />

        <CopyArrowSplitter
          tone="blue"
          title="Bấm nút ➔ để Copy từ Thẻ nhớ sang Ổ 1 • Kéo thanh này để chỉnh độ rộng cột"
          label="Chép sang Ổ 1"
          detail={`${copyCount} file${xmlExtra > 0 ? ` +${xmlExtra} XML` : ''}`}
          sub={formatBytes(copyBytes)}
          buttonTitle={`Chép ${copyCount} file${xmlExtra > 0 ? ` (+${xmlExtra} XML kèm theo)` : ''} · ${formatBytes(copyBytes)} ${cardSelected.size > 0 ? '(đang chọn)' : '(đang hiện)'} vào ${drive1View || 'thư mục đang mở ở Ổ 1'}`}
          disabled={busy || !cardPath || isDemoPath(cardPath) || !drive1View}
          onResizeStart={(e) => layout.startHorizontalResize(0, e)}
          onReset={layout.resetColumns}
          onCopy={() => void handleCopyCardToDrive1Only()}
        />

        <DriveColumn
          index={2}
          style={layout.columnStyle(2)}
          expanded={layout.expandedCol === 2}
          onToggleExpand={() => layout.toggleExpandCol(2)}
          nav={drive1Nav}
          drives={shared.drives}
          files={drive1Files}
          driveInfo={d1DriveInfo}
          insufficient={d1Insufficient}
          isDragOver={drive1Drop.isOver}
          dragCount={cardSelected.size}
          dropHandlers={drive1Drop.handlers}
          onRefresh={() => void refreshDrive1View()}
          onCommand={commandFor('d1')}
          pathActions={pathActionsFor('d1')}
          onPickFolder={() => handlePickFolder(2)}
          menuActions={drive1MenuActions}
          onSelectedChange={setD1Selected}
          dragType={DRAG_TYPES.drive1Files}
          infoStrip={
            <InfoStrip>
              {drive1View && isDriveRoot(drive1View) ? (
                <button
                  className="truncate text-amber-300 hover:text-amber-200 text-left"
                  onClick={() => openNewFolder('d1')}
                  title="Đang mở gốc ổ: nên tạo thư mục cho buổi quay rồi mở nó"
                >
                  ⚠ Đang ở gốc ổ — bấm để tạo Thư mục mới
                </button>
              ) : (
                <span className="truncate" title={drive1View}>
                  Thẻ chép vào: {drive1View ? baseNameOf(trimTrailingSeparators(drive1View)) ?? drive1View : '—'}
                </span>
              )}
              <span className="text-emerald-400 shrink-0">XXHash64</span>
            </InfoStrip>
          }
          footerRight={<span className="text-blue-400">Primary</span>}
        />

        <CopyArrowSplitter
          tone="emerald"
          title="Bấm nút ➔ để Sao lưu từ Ổ 1 sang Ổ 2 • Kéo thanh này để chỉnh độ rộng cột"
          label="Sao lưu sang Ổ 2"
          detail={d1Selected.size > 0 ? `${d1Selected.size} mục` : 'Cả thư mục'}
          sub={drive1View ? baseNameOf(trimTrailingSeparators(drive1View)) ?? '' : ''}
          buttonTitle={
            d1Selected.size > 0
              ? `Sao lưu ${d1Selected.size} mục đã chọn vào ${drive2View || 'Ổ 2'}`
              : `Sao lưu cả thư mục đang mở ở Ổ 1 vào ${d2Target || '(chưa mở thư mục Ổ 2)'}`
          }
          disabled={busy || !drive1View || !drive2View}
          onResizeStart={(e) => layout.startHorizontalResize(1, e)}
          onReset={layout.resetColumns}
          onCopy={() => void handleCopyDrive1ToDrive2Only()}
        />

        <DriveColumn
          index={3}
          style={layout.columnStyle(3)}
          expanded={layout.expandedCol === 3}
          onToggleExpand={() => layout.toggleExpandCol(3)}
          nav={drive2Nav}
          drives={shared.drives}
          files={drive2Files}
          driveInfo={d2DriveInfo}
          insufficient={d2Insufficient}
          isDragOver={drive2Drop.isOver}
          dragCount={d1Selected.size}
          dropHandlers={drive2Drop.handlers}
          onRefresh={() => void refreshDrive2View()}
          onCommand={commandFor('d2')}
          pathActions={pathActionsFor('d2')}
          onPickFolder={() => handlePickFolder(3)}
          menuActions={drive2MenuActions}
          onSelectedChange={setD2Selected}
          dragType={DRAG_TYPES.drive2Files}
          footerRight={<span className="text-emerald-400">Backup</span>}
        />

        <CopyArrowSplitter
          tone="purple"
          title="Bấm nút ➔ để Upload từ Ổ 2 lên Google Drive • Kéo thanh này để chỉnh độ rộng cột"
          label="Up lên Drive"
          detail={d2Selected.size > 0 ? `${d2Selected.size} mục` : 'Cả thư mục'}
          sub={shared.uploadPack === 'none' ? 'Không nén' : 'Có nén'}
          buttonTitle={
            d2Selected.size > 0
              ? `Upload ${d2Selected.size} mục đang chọn ở Ổ 2 lên Google Drive (${shared.uploadPack === 'none' ? 'Không nén' : 'Có nén'})`
              : `Upload cả thư mục đang mở ở Ổ 2 (${drive2View || 'chưa chọn'}) lên Google Drive (${shared.uploadPack === 'none' ? 'Không nén' : 'Có nén'})`
          }
          disabled={busy || !drive2View || !shared.driveAuth.signedIn || !parseGoogleDriveFolderId(shared.driveLink)}
          onResizeStart={(e) => layout.startHorizontalResize(2, e)}
          onReset={layout.resetColumns}
          onCopy={() => void handleUploadFromDrive2()}
        />

        <GoogleDriveColumn
          style={layout.columnStyle(4)}
          expanded={layout.expandedCol === 4}
          onToggleExpand={() => layout.toggleExpandCol(4)}
          driveAuth={shared.driveAuth}
          driveLink={shared.driveLink}
          parsedFolderId={parseGoogleDriveFolderId(shared.driveLink)}
          folderCheck={shared.driveFolderCheck}
          checkingLink={shared.checkingDriveLink}
          onOpenAuth={shared.openDriveAuth}
          onDriveLinkChange={shared.setDriveLink}
          onCheckLink={() => void shared.checkDriveAccess()}
          onRefresh={() => void shared.checkDriveLink(shared.driveLink, false)}
          picking={shared.pickingDriveFolder}
          isDragOver={driveDrop.isOver}
          dragCount={d2Selected.size}
          dropHandlers={driveDrop.handlers}
          onContextMenu={(e) => openContextMenu(e, buildDriveColumnMenu())}
        />
      </div>

      <BottomPanelSplitter onResizeStart={layout.startVerticalResize} onReset={layout.resetBottomHeight} />

      <PipelineBar
        projectName={tab.camFolder.trim() ? `${shared.projectName} · ${tab.camFolder.trim()}` : shared.projectName}
        heightPx={layout.bottomHeight}
        progress={progress}
        activityLogs={shared.activityLogs}
        isRunning={busy || watching}
        onCancel={handleCancel}
        onOpenReportPreview={() => setReportOpen(true)}
      />

      <CloudDriveWarningModal warning={cloudWarning} onAccept={acceptCloudWarning} onChooseOther={chooseOtherThanCloud} />
      <ConflictModal prompt={conflictPrompt} onChoose={resolveConflictPrompt} />
      <NameDialog prompt={namePrompt} onClose={() => setNamePrompt(null)} />
      <PropertiesDialog path={propsPath} drives={shared.drives} onClose={() => setPropsPath(null)} />

      <ReportPreviewModal
        open={reportOpen}
        onClose={() => setReportOpen(false)}
        projectName={shared.projectName}
        targetDate={shared.targetDate}
        driveLink={shared.driveLink}
        mediaReport={mediaReport}
        backupReport={backupReport}
      />
    </div>
  );
}
