import React, { useEffect, useMemo, useState } from 'react';
import {
  Cloud,
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Database,
  Download,
  FileSpreadsheet,
  FileText,
  HardDriveDownload,
  RefreshCw,
  Save,
  ScanText,
  Upload,
} from 'lucide-react';
import { normalizeDigitsToEnBrowser, toDisplayDigits, TRANSLATIONS } from '../i18n.ts';
import { apiFetch } from '../lib/api.ts';
import {
  commitActiveOcrJob,
  loadJobsAndDatasets,
  retryPendingOcrPages,
  selectOcrJob,
  selectPreviewPage,
  selectSpreadsheetForImport,
  setImportDatasetName,
  setOcrContext,
  setOcrFeedback,
  startPdfOrImageUpload,
  startSpreadsheetImportJob,
  syncCloudFilesOnStartup,
  updateOcrDraft,
  useBackgroundJobs,
  verifyAllOcrDrafts,
} from '../lib/background-jobs.ts';
import {
  downloadCloudFile,
  isCloudSyncAuthenticated,
  type CloudFileMeta,
} from '../lib/cloud-sync.ts';
import { exportVotersToExcel } from '../lib/export-utils.ts';
import { getUploadedFileBlob } from '../lib/offline-db.ts';
import type {
  AppLanguage,
  AuthUser,
  DatasetInfo,
  OcrDraftItem,
  VoterRecord,
} from '../types.ts';

const DRAFTS_PER_PAGE = 25;

interface OcrDraftRowCardProps {
  draft: OcrDraftItem;
  lang: AppLanguage;
  onUpdate: (draft: OcrDraftItem, patch: Partial<OcrDraftItem>) => void;
}

const OcrDraftRowCard: React.FC<OcrDraftRowCardProps> = React.memo(
  ({ draft, lang, onUpdate }) => {
    const t = TRANSLATIONS[lang];
    const [serialNo, setSerialNo] = useState(draft.serialNo || '');
    const [voterNameBn, setVoterNameBn] = useState(draft.voterNameBn);
    const [voterNameEn, setVoterNameEn] = useState(draft.voterNameEn || '');
    const [voterNo, setVoterNo] = useState(draft.voterNo || '');
    const [dateOfBirth, setDateOfBirth] = useState(draft.dateOfBirth || '');
    const [occupation, setOccupation] = useState(draft.occupation || '');
    const [fatherName, setFatherName] = useState(draft.fatherName || '');
    const [motherName, setMotherName] = useState(draft.motherName || '');
    const [area, setArea] = useState(draft.area || '');
    const [wardNo, setWardNo] = useState(draft.wardNo || '');
    const [houseAddress, setHouseAddress] = useState(draft.houseAddress || '');

    useEffect(() => {
      setSerialNo(draft.serialNo || '');
      setVoterNameBn(draft.voterNameBn);
      setVoterNameEn(draft.voterNameEn || '');
      setVoterNo(draft.voterNo || '');
      setDateOfBirth(draft.dateOfBirth || '');
      setOccupation(draft.occupation || '');
      setFatherName(draft.fatherName || '');
      setMotherName(draft.motherName || '');
      setArea(draft.area || '');
      setWardNo(draft.wardNo || '');
      setHouseAddress(draft.houseAddress || '');
    }, [
      draft.id,
      draft.serialNo,
      draft.voterNameBn,
      draft.voterNameEn,
      draft.voterNo,
      draft.dateOfBirth,
      draft.occupation,
      draft.fatherName,
      draft.motherName,
      draft.area,
      draft.wardNo,
      draft.houseAddress,
    ]);

    return (
      <div
        className={`rounded-xl border p-3.5 space-y-2.5 text-xs ${
          draft.hasWarning
            ? 'border-amber-300 bg-amber-50/40 dark:border-amber-800 dark:bg-amber-950/20'
            : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-mono-tabular">
            <span className="font-bold text-blue-700 dark:text-blue-400">
              {t.search.page} {toDisplayDigits(draft.pageNumber, lang)} · #
              {toDisplayDigits(draft.serialNo || '', lang)}
            </span>
            <span className="text-slate-500">OCR {draft.confidence}%</span>
            <span className="text-slate-500">· {draft.reviewStatus}</span>
          </div>
          {draft.hasWarning && (
            <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300 font-medium">
              <AlertTriangle className="h-3.5 w-3.5" />
              {draft.warningReason || 'Check Bengali text / Voter No'}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <input
            type="text"
            value={serialNo}
            onChange={(e) => setSerialNo(e.target.value)}
            onBlur={() =>
              serialNo !== (draft.serialNo || '') &&
              onUpdate(draft, { serialNo })
            }
            placeholder={t.search.serialNo}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono-tabular dark:border-slate-700 dark:bg-slate-800"
          />
          <input
            type="text"
            value={voterNameBn}
            onChange={(e) => setVoterNameBn(e.target.value)}
            onBlur={() =>
              voterNameBn !== draft.voterNameBn &&
              onUpdate(draft, { voterNameBn })
            }
            placeholder={t.search.voterName}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-semibold dark:border-slate-700 dark:bg-slate-800"
          />
          <input
            type="text"
            value={voterNameEn}
            onChange={(e) => setVoterNameEn(e.target.value)}
            onBlur={() =>
              voterNameEn !== (draft.voterNameEn || '') &&
              onUpdate(draft, { voterNameEn })
            }
            placeholder={lang === 'bn' ? 'নাম (ইংরেজি)' : 'Name (English)'}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
          />
          <input
            type="text"
            value={voterNo}
            onChange={(e) => setVoterNo(e.target.value)}
            onBlur={() =>
              voterNo !== (draft.voterNo || '') &&
              onUpdate(draft, { voterNo })
            }
            placeholder={t.detail.voterNo}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono-tabular dark:border-slate-700 dark:bg-slate-800"
          />
          <input
            type="text"
            value={dateOfBirth}
            onChange={(e) => setDateOfBirth(e.target.value)}
            onBlur={() =>
              dateOfBirth !== (draft.dateOfBirth || '') &&
              onUpdate(draft, { dateOfBirth })
            }
            placeholder={t.detail.dob}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono-tabular dark:border-slate-700 dark:bg-slate-800"
          />
          <input
            type="text"
            value={occupation}
            onChange={(e) => setOccupation(e.target.value)}
            onBlur={() =>
              occupation !== (draft.occupation || '') &&
              onUpdate(draft, { occupation })
            }
            placeholder={t.detail.occupation}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
          />
          <input
            type="text"
            value={fatherName}
            onChange={(e) => setFatherName(e.target.value)}
            onBlur={() =>
              fatherName !== (draft.fatherName || '') &&
              onUpdate(draft, { fatherName })
            }
            placeholder={t.detail.fatherName}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
          />
          <input
            type="text"
            value={motherName}
            onChange={(e) => setMotherName(e.target.value)}
            onBlur={() =>
              motherName !== (draft.motherName || '') &&
              onUpdate(draft, { motherName })
            }
            placeholder={t.detail.motherName}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
          />
          <select
            value={draft.parentsStatus || 'both_alive'}
            onChange={(e) =>
              onUpdate(draft, { parentsStatus: e.target.value })
            }
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
          >
            <option value="both_alive">{t.search.bothAlive}</option>
            <option value="father_deceased">{t.search.fatherDeceased}</option>
            <option value="mother_deceased">{t.search.motherDeceased}</option>
            <option value="both_deceased">{t.search.bothDeceased}</option>
          </select>
          <select
            value={draft.gender || 'male'}
            onChange={(e) => onUpdate(draft, { gender: e.target.value })}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
          >
            <option value="male">{t.search.male}</option>
            <option value="female">{t.search.female}</option>
            <option value="other">{t.search.other}</option>
          </select>
          <input
            type="text"
            value={area}
            onChange={(e) => setArea(e.target.value)}
            onBlur={() =>
              area !== (draft.area || '') && onUpdate(draft, { area })
            }
            placeholder={t.search.selectArea}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
          />
          <input
            type="text"
            value={wardNo}
            onChange={(e) => setWardNo(e.target.value)}
            onBlur={() =>
              wardNo !== (draft.wardNo || '') && onUpdate(draft, { wardNo })
            }
            placeholder={t.search.ward}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono-tabular dark:border-slate-700 dark:bg-slate-800"
          />
          <input
            type="text"
            value={houseAddress}
            onChange={(e) => setHouseAddress(e.target.value)}
            onBlur={() =>
              houseAddress !== (draft.houseAddress || '') &&
              onUpdate(draft, { houseAddress })
            }
            placeholder={t.detail.address}
            className="sm:col-span-3 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
          />
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() =>
              onUpdate(draft, {
                hasWarning: false,
                reviewStatus: 'approved',
              })
            }
            className="inline-flex items-center gap-1 rounded-lg bg-blue-50 px-2.5 py-1 font-semibold text-blue-700 hover:bg-blue-100 dark:bg-blue-950 dark:text-blue-300 cursor-pointer"
          >
            <Save className="h-3 w-3" />
            <span>{t.common.verify}</span>
          </button>
        </div>
      </div>
    );
  }
);

export const DataAndOcrView: React.FC<{
  lang: AppLanguage;
  user: AuthUser;
  onDataMutated: () => void;
  onOpenDatasetRecords?: (datasetId: number) => void;
}> = ({ lang, user, onDataMutated, onOpenDatasetRecords }) => {
  const t = TRANSLATIONS[lang];
  const isAdmin = user.role === 'admin' || user.permissions.canManageUsers;
  const bg = useBackgroundJobs();

  const [subTab, setSubTab] = useState<'ocr' | 'import' | 'datasets'>('ocr');
  const [draftFilter, setDraftFilter] = useState<'all' | 'warnings' | 'pending'>('all');
  const [draftPdfPageFilter, setDraftPdfPageFilter] = useState<number>(0);
  const [draftPage, setDraftPage] = useState<number>(1);
  const [committing, setCommitting] = useState(false);
  const [verifyingAll, setVerifyingAll] = useState(false);
  const [localError, setLocalError] = useState('');

  const [downloadingFileId, setDownloadingFileId] = useState<string | null>(null);
  const cloudAuthReady = isCloudSyncAuthenticated();

  useEffect(() => {
    void loadJobsAndDatasets();
    if (isCloudSyncAuthenticated()) {
      void syncCloudFilesOnStartup();
    }
  }, []);

  const handleDownloadPreservedFile = async (fileId: string) => {
    setDownloadingFileId(fileId);
    try {
      const entry = await getUploadedFileBlob(fileId);
      if (entry) {
        const url = URL.createObjectURL(entry.blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = entry.fileName;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        return;
      }
      const cf = bg.cloudFiles.find((c) => c.fileId === fileId);
      if (cf) {
        await downloadCloudFile(cf);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDownloadingFileId(null);
    }
  };

  const handleDownloadCloudEntry = async (cf: CloudFileMeta) => {
    setDownloadingFileId(cf.fileId);
    setLocalError('');
    try {
      await downloadCloudFile(cf);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Cloud download failed.');
    } finally {
      setDownloadingFileId(null);
    }
  };

  const handlePdfOrImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setLocalError('');
    setDraftPage(1);
    setDraftPdfPageFilter(0);
    // Start in background manager so leaving this tab never cancels the upload
    void startPdfOrImageUpload(files, lang);
    e.target.value = '';
  };

  const handleSpreadsheetSelect = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setLocalError('');
    await selectSpreadsheetForImport(file, lang, true);
    e.target.value = '';
  };

  const handleVerifyAll = async () => {
    if (!bg.activeJob || verifyingAll) return;
    setVerifyingAll(true);
    try {
      await verifyAllOcrDrafts(lang);
    } finally {
      setVerifyingAll(false);
    }
  };

  const handleCommitJob = async () => {
    if (!bg.activeJob || committing) return;
    setCommitting(true);
    try {
      await commitActiveOcrJob(lang);
    } finally {
      setCommitting(false);
    }
  };

  const handleExportDraftsExcel = () => {
    const mapped: VoterRecord[] = bg.drafts.map((d) => ({
      id: d.id,
      datasetId: bg.activeJob?.datasetId ?? null,
      serialNo: d.serialNo || '',
      serialNum: Number(
        normalizeDigitsToEnBrowser(d.serialNo || '0').replace(/\D/g, '') || 0
      ),
      voterNo: d.voterNo || '',
      voterNameBn: d.voterNameBn,
      voterNameEn: d.voterNameEn,
      fatherName: d.fatherName,
      motherName: d.motherName,
      spouseName: null,
      parentsStatus: d.parentsStatus || 'both_alive',
      dateOfBirth: d.dateOfBirth,
      age: null,
      gender: d.gender || 'male',
      occupation: d.occupation,
      houseAddress: d.houseAddress,
      area: d.area || '',
      wardNo: d.wardNo || '',
      unionMunicipality: d.unionMunicipality || '',
      upazila: d.upazila || '',
      district: d.district || '',
      division: null,
      sourceType: 'ocr_pdf',
      ocrConfidence: d.confidence,
      verificationStatus: d.reviewStatus,
      notes: d.warningReason,
      createdAt: new Date().toISOString(),
    }));
    exportVotersToExcel(
      mapped,
      `ocr-review-${bg.activeJob?.id || 'drafts'}.xlsx`
    );
  };

  const handleToggleDatasetField = async (
    ds: DatasetInfo,
    patch: Partial<DatasetInfo>
  ) => {
    setLocalError('');
    setOcrFeedback({ error: '' });
    try {
      await apiFetch(`/api/datasets/${ds.id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      await loadJobsAndDatasets();
      onDataMutated();
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Could not update dataset.'
      );
    }
  };

  const handleBackupDataset = async (ds: DatasetInfo) => {
    setLocalError('');
    try {
      const data = await apiFetch<Record<string, unknown>>(
        `/api/datasets/${ds.id}/backup`,
        { method: 'POST' }
      );
      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `dataset-${ds.id}-backup-${ds.version}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Dataset backup failed.'
      );
    }
  };

  const draftPageNumbers = useMemo(() => {
    const nums = new Set<number>();
    for (const d of bg.drafts) {
      nums.add(d.pageNumber);
    }
    return Array.from(nums).sort((a, b) => a - b);
  }, [bg.drafts]);

  const filteredDrafts = useMemo(() => {
    return bg.drafts.filter((d) => {
      if (draftPdfPageFilter > 0 && d.pageNumber !== draftPdfPageFilter) {
        return false;
      }
      if (draftFilter === 'warnings') return d.hasWarning;
      if (draftFilter === 'pending') return d.reviewStatus === 'pending';
      return true;
    });
  }, [bg.drafts, draftFilter, draftPdfPageFilter]);

  const totalDraftPages = Math.max(
    1,
    Math.ceil(filteredDrafts.length / DRAFTS_PER_PAGE)
  );
  const safeDraftPage = Math.min(draftPage, totalDraftPages);
  const pagedDrafts = useMemo(() => {
    const start = (safeDraftPage - 1) * DRAFTS_PER_PAGE;
    return filteredDrafts.slice(start, start + DRAFTS_PER_PAGE);
  }, [filteredDrafts, safeDraftPage]);

  const warningCount = useMemo(
    () => bg.drafts.filter((d) => d.hasWarning).length,
    [bg.drafts]
  );

  const displayError = localError || bg.ocrError || bg.importError;
  const ocrPct = Math.min(
    100,
    Math.round(
      (bg.ocrProgress.current / Math.max(1, bg.ocrProgress.total)) * 100
    )
  );
  const hasPreviewPanel =
    Object.keys(bg.pagePreviews).length > 0 || bg.totalTaskPages > 0;

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white">
            {lang === 'bn'
              ? 'ডেটা ম্যানেজমেন্ট ও বাংলা পিডিএফ OCR'
              : 'Data Management & Bengali PDF OCR'}
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            {lang === 'bn'
              ? 'যেকোনো আকারের পিডিএফ ব্যাকগ্রাউন্ডে স্বয়ংক্রিয়ভাবে আপলোড ও এক্সট্রাক্ট হয় — আপনি নিশ্চিন্তে অন্য কাজ চালিয়ে যেতে পারেন'
              : 'Any size PDF extracts continuously in the background while you work across other sections'}
          </p>
        </div>

        <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-800">
          <button
            type="button"
            onClick={() => setSubTab('ocr')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold cursor-pointer ${
              subTab === 'ocr'
                ? 'bg-white text-blue-700 shadow-sm dark:bg-slate-900 dark:text-blue-400'
                : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            <ScanText className="h-3.5 w-3.5" />
            <span>{lang === 'bn' ? 'PDF বাংলা OCR' : 'PDF Bengali OCR'}</span>
          </button>
          {isAdmin && (
            <>
              <button
                type="button"
                onClick={() => setSubTab('import')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold cursor-pointer ${
                  subTab === 'import'
                    ? 'bg-white text-blue-700 shadow-sm dark:bg-slate-900 dark:text-blue-400'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                <FileSpreadsheet className="h-3.5 w-3.5" />
                <span>{lang === 'bn' ? 'CSV/Excel ইমপোর্ট' : 'CSV / Excel'}</span>
              </button>
              <button
                type="button"
                onClick={() => setSubTab('datasets')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold cursor-pointer ${
                  subTab === 'datasets'
                    ? 'bg-white text-blue-700 shadow-sm dark:bg-slate-900 dark:text-blue-400'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                <Database className="h-3.5 w-3.5" />
                <span>{lang === 'bn' ? 'তালিকা ও ব্যাকআপ' : 'Datasets & Backup'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {displayError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 p-3.5 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          <span>{displayError}</span>
          {bg.pendingRetryCount > 0 && !bg.ocrProgress.running && (
            <button
              type="button"
              onClick={() => void retryPendingOcrPages(lang)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-red-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-800 cursor-pointer shrink-0"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>
                {lang === 'bn'
                  ? `বাকি ${toDisplayDigits(bg.pendingRetryCount, lang)} পৃষ্ঠা পুনরায় চেষ্টা করুন`
                  : `Retry ${bg.pendingRetryCount} Remaining Pages`}
              </span>
            </button>
          )}
        </div>
      )}

      {bg.ocrNotice && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 p-3.5 text-sm text-blue-800 dark:border-blue-900 dark:bg-blue-950/40 dark:text-blue-200">
          {bg.ocrNotice}
        </div>
      )}

      {subTab === 'ocr' && (
        <div className="space-y-5">
          {/* Upload & Context Panel */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 space-y-4">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">
              {lang === 'bn'
                ? '১. স্ক্যান করা ভোটার তালিকা PDF বা ছবি আপলোড করুন'
                : '1. Upload Scanned Voter List PDF or Page Images'}
            </h2>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div>
                <label className="font-semibold text-slate-600 dark:text-slate-300">
                  {t.search.district}
                </label>
                <input
                  type="text"
                  value={bg.ocrContext.district}
                  onChange={(e) =>
                    setOcrContext((c) => ({ ...c, district: e.target.value }))
                  }
                  className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
                />
              </div>
              <div>
                <label className="font-semibold text-slate-600 dark:text-slate-300">
                  {t.search.upazila}
                </label>
                <input
                  type="text"
                  value={bg.ocrContext.upazila}
                  onChange={(e) =>
                    setOcrContext((c) => ({ ...c, upazila: e.target.value }))
                  }
                  className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
                />
              </div>
              <div>
                <label className="font-semibold text-slate-600 dark:text-slate-300">
                  {t.search.union}
                </label>
                <input
                  type="text"
                  value={bg.ocrContext.unionMunicipality}
                  onChange={(e) =>
                    setOcrContext((c) => ({
                      ...c,
                      unionMunicipality: e.target.value,
                    }))
                  }
                  className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
                />
              </div>
              <div>
                <label className="font-semibold text-slate-600 dark:text-slate-300">
                  {t.search.ward} & {t.search.selectArea}
                </label>
                <div className="mt-1 flex gap-2">
                  <input
                    type="text"
                    value={bg.ocrContext.wardNo}
                    onChange={(e) =>
                      setOcrContext((c) => ({ ...c, wardNo: e.target.value }))
                    }
                    placeholder="৩"
                    className="w-20 rounded-xl border border-slate-300 px-2.5 py-2 dark:border-slate-700 dark:bg-slate-800"
                  />
                  <input
                    type="text"
                    value={bg.ocrContext.area}
                    onChange={(e) =>
                      setOcrContext((c) => ({ ...c, area: e.target.value }))
                    }
                    placeholder="এলাকা"
                    className="flex-1 rounded-xl border border-slate-300 px-2.5 py-2 dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 rounded-xl border border-dashed border-blue-300 bg-blue-50/50 p-4 dark:border-blue-800 dark:bg-blue-950/20">
              <div className="flex items-center gap-3">
                <FileText className="h-8 w-8 text-blue-700 dark:text-blue-400 shrink-0" />
                <div>
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    {lang === 'bn'
                      ? 'ছবি-আকারের পিডিএফ (PDF) অথবা স্ক্যান করা পেজ ছবি নির্বাচন করুন'
                      : 'Select Scanned PDF or Image Pages (.pdf, .png, .jpg)'}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {lang === 'bn'
                      ? 'বড় PDF ফাইলও পৃষ্ঠা-পৃষ্ঠা করে ব্যাকগ্রাউন্ডে নির্বিঘ্নে সম্পন্ন হবে — অন্য ট্যাবে গেলেও বন্ধ হবে না'
                      : 'Large PDFs stream and extract smoothly in the background even while browsing other tabs'}
                  </p>
                </div>
              </div>

              <label
                className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold text-white whitespace-nowrap shrink-0 ${
                  bg.ocrProgress.running
                    ? 'bg-blue-400 cursor-not-allowed'
                    : 'bg-blue-700 hover:bg-blue-800 cursor-pointer'
                }`}
              >
                <Upload className="h-4 w-4" />
                <span>
                  {bg.ocrProgress.running
                    ? lang === 'bn'
                      ? 'ব্যাকগ্রাউন্ডে চলছে...'
                      : 'Running in Background...'
                    : lang === 'bn'
                      ? 'PDF / ছবি আপলোড'
                      : 'Upload PDF / Images'}
                </span>
                <input
                  type="file"
                  accept="application/pdf,image/*"
                  multiple
                  disabled={bg.ocrProgress.running}
                  onChange={handlePdfOrImageUpload}
                  className="hidden"
                />
              </label>
            </div>

            {bg.ocrProgress.running && (
              <div className="space-y-2 rounded-xl border border-blue-200 bg-blue-50 p-3.5 dark:border-blue-900 dark:bg-blue-950/40">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-blue-800 dark:text-blue-200">
                  <span className="flex items-center gap-2 min-w-0 truncate">
                    <RefreshCw className="h-3.5 w-3.5 animate-spin shrink-0" />
                    <span className="truncate">{bg.ocrProgress.statusText}</span>
                  </span>
                  <span className="font-mono-tabular shrink-0">
                    {toDisplayDigits(ocrPct, lang)}%
                  </span>
                </div>
                <div className="h-2 w-full rounded-full bg-blue-200 dark:bg-blue-900 overflow-hidden">
                  <div
                    className="h-full bg-blue-700 transition-all duration-300"
                    style={{ width: `${ocrPct}%` }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Preserved Uploaded Files & Cloud Synced OCR Jobs */}
          {(bg.jobs.length > 0 || bg.uploadedFiles.length > 0 || bg.cloudFiles.length > 0) && (
            <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-bold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                  <Cloud className="h-4 w-4 text-blue-700 dark:text-blue-400" />
                  <span>
                    {lang === 'bn'
                      ? 'আপলোডকৃত ফাইলসমূহ (ক্লাউডে সংরক্ষিত — সব মোবাইলে অটোমেটিক দেখা যাবে):'
                      : 'Uploaded Files (Synced to Cloud — Automatically Available Across Devices):'}
                  </span>
                </p>
                {cloudAuthReady && (
                  <button
                    type="button"
                    disabled={bg.cloudSyncing}
                    onClick={() => void syncCloudFilesOnStartup(true)}
                    className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-100 disabled:opacity-50 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300 cursor-pointer"
                  >
                    <RefreshCw className={`h-3 w-3 ${bg.cloudSyncing ? 'animate-spin' : ''}`} />
                    <span>
                      {bg.cloudSyncing
                        ? lang === 'bn'
                          ? 'সিঙ্ক হচ্ছে...'
                          : 'Syncing...'
                        : lang === 'bn'
                          ? 'ক্লাউড সিঙ্ক'
                          : 'Sync Cloud'}
                    </span>
                  </button>
                )}
              </div>

              {!cloudAuthReady && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-lg px-2.5 py-1.5">
                  {lang === 'bn'
                    ? 'অন্য মোবাইলে ফাইল অটোমেটিক পেতে লগইন স্ক্রিনে Google দিয়ে সাইন-ইন করুন।'
                    : 'Sign in with Google on the login screen to automatically sync files across mobile devices.'}
                </p>
              )}

              {bg.cloudSyncError && (
                <p className="text-[11px] text-red-600 dark:text-red-400">
                  {bg.cloudSyncError}
                </p>
              )}

              <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                {bg.jobs.slice(0, 20).map((job) => {
                  const preserved = bg.uploadedFiles.find(
                    (f) => f.jobId === job.id || f.fileName === job.fileName
                  );
                  const matchingDataset = bg.datasets.find((d) => d.id === job.datasetId);
                  const matchingCloud = bg.cloudFiles.find(
                    (cf) =>
                      cf.kind === 'pdf' &&
                      (matchingDataset?.version === `cloud:${cf.fileId.slice(0, 40)}` ||
                        cf.fileName === job.fileName)
                  );
                  return (
                    <div
                      key={`job-${job.id}`}
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border p-2.5 text-xs ${
                        bg.activeJob?.id === job.id
                          ? 'border-blue-700 bg-blue-50/70 dark:border-blue-500 dark:bg-blue-950/40'
                          : 'border-slate-200 bg-slate-50/70 dark:border-slate-700 dark:bg-slate-800/50'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setDraftPage(1);
                          setDraftPdfPageFilter(0);
                          void selectOcrJob(job.id);
                        }}
                        className="text-left min-w-0 flex-1 cursor-pointer"
                      >
                        <p className="font-semibold text-slate-900 dark:text-white break-all">
                          {job.fileName}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono-tabular mt-0.5 flex flex-wrap items-center gap-1.5">
                          <span>
                            {toDisplayDigits(job.extractedCount, lang)}{' '}
                            {lang === 'bn' ? 'টি রেকর্ড' : 'rows'} ·{' '}
                            {job.status === 'completed'
                              ? lang === 'bn'
                                ? 'যাচাইকৃত ও ডেটাবেসে সংরক্ষিত'
                                : 'Verified & Saved'
                              : job.status}
                          </span>
                          {matchingCloud && (
                            <span className="inline-flex items-center gap-1 text-blue-700 dark:text-blue-300 font-semibold">
                              · <Cloud className="h-3 w-3" />{' '}
                              {lang === 'bn' ? 'ক্লাউডে সংরক্ষিত' : 'In Cloud'}
                            </span>
                          )}
                        </p>
                      </button>

                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        {(preserved || matchingCloud) && (
                          <button
                            type="button"
                            disabled={
                              downloadingFileId === (preserved?.id || matchingCloud?.fileId)
                            }
                            onClick={() =>
                              matchingCloud
                                ? void handleDownloadCloudEntry(matchingCloud)
                                : preserved
                                  ? void handleDownloadPreservedFile(preserved.id)
                                  : undefined
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
                          >
                            <Download className="h-3 w-3" />
                            <span>
                              {downloadingFileId === (preserved?.id || matchingCloud?.fileId)
                                ? lang === 'bn'
                                  ? 'ডাউনলোড...'
                                  : 'Downloading...'
                                : lang === 'bn'
                                  ? 'ফাইল'
                                  : 'File'}
                            </span>
                          </button>
                        )}
                        {job.datasetId && onOpenDatasetRecords && (
                          <button
                            type="button"
                            onClick={() => onOpenDatasetRecords(job.datasetId!)}
                            className="inline-flex items-center gap-1 rounded-lg bg-blue-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-800 cursor-pointer"
                          >
                            <span>
                              {lang === 'bn' ? 'তালিকা দেখুন' : 'View List'}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}

                {bg.cloudFiles
                  .filter(
                    (cf) =>
                      cf.kind === 'pdf' &&
                      !bg.jobs.some((j) => j.fileName === cf.fileName)
                  )
                  .map((cf) => (
                    <div
                      key={`cloud-${cf.fileId}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-200 bg-blue-50/40 p-2.5 text-xs dark:border-blue-900 dark:bg-blue-950/20"
                    >
                      <div className="text-left min-w-0 flex-1">
                        <p className="font-semibold text-slate-900 dark:text-white break-all">
                          {cf.fileName}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono-tabular mt-0.5 flex flex-wrap items-center gap-1.5">
                          <span>
                            {toDisplayDigits(cf.extractedCount, lang)}{' '}
                            {lang === 'bn' ? 'টি রেকর্ড' : 'rows'}
                          </span>
                          <span className="inline-flex items-center gap-1 text-blue-700 dark:text-blue-300 font-semibold">
                            · <Cloud className="h-3 w-3" />{' '}
                            {lang === 'bn' ? 'ক্লাউডে সংরক্ষিত' : 'In Cloud'}
                          </span>
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={downloadingFileId === cf.fileId}
                          onClick={() => void handleDownloadCloudEntry(cf)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
                        >
                          <Download className="h-3 w-3" />
                          <span>{lang === 'bn' ? 'ফাইল' : 'File'}</span>
                        </button>
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          )}

          {/* Side-by-Side Error Correction & Verification Workbench */}
          {bg.activeJob && bg.drafts.length > 0 && (
            <div className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 max-w-full">
                  <h2 className="text-base font-bold text-slate-900 dark:text-white">
                    {lang === 'bn'
                      ? '২. বাংলা OCR ত্রুটি সংশোধন ও যাচাইকরণ'
                      : '2. Error Correction & Verification Workbench'}
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5 font-mono-tabular break-all">
                    {bg.activeJob.fileName} · {toDisplayDigits(bg.drafts.length, lang)}{' '}
                    {lang === 'bn' ? 'টি রেকর্ড এক্সট্রাক্ট হয়েছে' : 'extracted records'}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex rounded-xl bg-slate-100 p-1 text-xs dark:bg-slate-800">
                    <button
                      type="button"
                      onClick={() => {
                        setDraftFilter('all');
                        setDraftPage(1);
                      }}
                      className={`rounded-lg px-2.5 py-1 font-medium cursor-pointer ${
                        draftFilter === 'all'
                          ? 'bg-white text-blue-700 shadow-sm dark:bg-slate-900'
                          : ''
                      }`}
                    >
                      {lang === 'bn' ? 'সব' : 'All'} ({toDisplayDigits(bg.drafts.length, lang)})
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDraftFilter('warnings');
                        setDraftPage(1);
                      }}
                      className={`rounded-lg px-2.5 py-1 font-medium cursor-pointer ${
                        draftFilter === 'warnings'
                          ? 'bg-white text-amber-700 shadow-sm dark:bg-slate-900'
                          : ''
                      }`}
                    >
                      {lang === 'bn' ? 'সতর্কতা' : 'Warnings'} (
                      {toDisplayDigits(warningCount, lang)})
                    </button>
                  </div>

                  {draftPageNumbers.length > 1 && (
                    <select
                      value={draftPdfPageFilter}
                      onChange={(e) => {
                        const p = Number(e.target.value);
                        setDraftPdfPageFilter(p);
                        setDraftPage(1);
                        if (p > 0) void selectPreviewPage(p);
                      }}
                      className="rounded-xl border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                    >
                      <option value={0}>
                        {lang === 'bn' ? 'সব PDF পৃষ্ঠা' : 'All PDF Pages'}
                      </option>
                      {draftPageNumbers.map((p) => (
                        <option key={p} value={p}>
                          {t.search.page} {toDisplayDigits(p, lang)}
                        </option>
                      ))}
                    </select>
                  )}

                  {bg.drafts.some(
                    (d) =>
                      (d.reviewStatus === 'pending' || d.reviewStatus === 'corrected') &&
                      !d.committedVoterId
                  ) && (
                    <button
                      type="button"
                      disabled={verifyingAll}
                      onClick={handleVerifyAll}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-800 hover:bg-blue-100 disabled:opacity-60 dark:border-blue-800 dark:bg-blue-950/60 dark:text-blue-200 cursor-pointer"
                    >
                      <Save className="h-3.5 w-3.5" />
                      <span>
                        {verifyingAll
                          ? t.common.loading
                          : lang === 'bn'
                            ? 'সব যাচাই করুন'
                            : 'Verify All'}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={handleExportDraftsExcel}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
                  >
                    <FileSpreadsheet className="h-3.5 w-3.5" />
                    <span>{lang === 'bn' ? 'এক্সেলে নিন' : 'Export Excel'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={committing}
                    onClick={handleCommitJob}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-60 cursor-pointer"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>
                      {committing
                        ? t.common.loading
                        : lang === 'bn'
                          ? 'যাচাইকৃত তথ্য ডেটাবেসে সংরক্ষণ করুন'
                          : 'Commit Verified Records to DB'}
                    </span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
                {/* Original Scanned Page Preview */}
                {hasPreviewPanel && (
                  <div className="xl:col-span-4 rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950">
                    <div className="flex items-center justify-between mb-2 text-xs">
                      <span className="font-semibold">
                        {lang === 'bn' ? 'মূল স্ক্যান করা পৃষ্ঠা' : 'Scanned Source Page'}
                      </span>
                      <select
                        value={bg.selectedPagePreview}
                        onChange={(e) =>
                          void selectPreviewPage(Number(e.target.value))
                        }
                        className="rounded-lg border border-slate-300 bg-white px-2 py-1 dark:border-slate-700 dark:bg-slate-800"
                      >
                        {(bg.totalTaskPages > 0
                          ? Array.from({ length: bg.totalTaskPages }, (_, i) => i + 1)
                          : Object.keys(bg.pagePreviews)
                              .map(Number)
                              .sort((a, b) => a - b)
                        ).map((p) => (
                          <option key={p} value={p}>
                            {t.search.page} {toDisplayDigits(p, lang)}
                          </option>
                        ))}
                      </select>
                    </div>
                    {bg.pagePreviews[bg.selectedPagePreview] ? (
                      <img
                        src={bg.pagePreviews[bg.selectedPagePreview]}
                        alt={`Scanned page ${bg.selectedPagePreview}`}
                        className="w-full rounded-lg border border-slate-200 object-contain max-h-[540px]"
                      />
                    ) : (
                      <div className="flex h-48 items-center justify-center rounded-lg border border-dashed border-slate-300 text-xs text-slate-500 dark:border-slate-700">
                        {lang === 'bn'
                          ? 'পৃষ্ঠার ছবি লোড হচ্ছে...'
                          : 'Loading page preview...'}
                      </div>
                    )}
                  </div>
                )}

                {/* Paginated Editable Verification List */}
                <div
                  className={`${
                    hasPreviewPanel ? 'xl:col-span-8' : 'xl:col-span-12'
                  } space-y-3`}
                >
                  <div className="space-y-3 max-h-[600px] overflow-y-auto pr-1">
                    {pagedDrafts.map((d) => (
                      <OcrDraftRowCard
                        key={d.id}
                        draft={d}
                        lang={lang}
                        onUpdate={updateOcrDraft}
                      />
                    ))}
                    {pagedDrafts.length === 0 && (
                      <div className="rounded-xl border border-slate-200 p-6 text-center text-xs text-slate-500 dark:border-slate-800">
                        {t.common.noData}
                      </div>
                    )}
                  </div>

                  {totalDraftPages > 1 && (
                    <div className="flex items-center justify-between border-t border-slate-200 pt-3 text-xs dark:border-slate-800">
                      <span className="font-mono-tabular text-slate-500">
                        {t.search.page} {toDisplayDigits(safeDraftPage, lang)} /{' '}
                        {toDisplayDigits(totalDraftPages, lang)} (
                        {toDisplayDigits(filteredDrafts.length, lang)}{' '}
                        {lang === 'bn' ? 'টি রেকর্ড' : 'records'})
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={safeDraftPage <= 1}
                          onClick={() => setDraftPage((p) => Math.max(1, p - 1))}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium disabled:opacity-40 dark:border-slate-700 cursor-pointer"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" />
                          <span>{lang === 'bn' ? 'আগের' : 'Previous'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={safeDraftPage >= totalDraftPages}
                          onClick={() =>
                            setDraftPage((p) => Math.min(totalDraftPages, p + 1))
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium disabled:opacity-40 dark:border-slate-700 cursor-pointer"
                        >
                          <span>{lang === 'bn' ? 'পরবর্তী' : 'Next'}</span>
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {subTab === 'import' && isAdmin && (
        <div className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                {lang === 'bn'
                  ? 'CSV / Excel (.xlsx) / JSON ডেটা ইমপোর্ট'
                  : 'CSV / Excel (.xlsx) / JSON Data Import'}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {lang === 'bn'
                  ? 'ফাইল নির্বাচন করলেই স্বয়ংক্রিয়ভাবে যাচাই ও ডেটাবেসে সংরক্ষিত হবে এবং মূল ফাইলটি সংরক্ষিত থাকবে'
                  : 'Automatic validation, duplicate detection, file preservation, and immediate database save'}
              </p>
            </div>
            <label className="inline-flex items-center gap-2 rounded-xl bg-blue-700 px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-800 cursor-pointer shrink-0">
              <Upload className="h-4 w-4" />
              <span>
                {bg.importProgress.running
                  ? bg.importProgress.statusText
                  : lang === 'bn'
                    ? 'ফাইল আপলোড ও সংরক্ষণ করুন'
                    : 'Upload & Auto-Save File'}
              </span>
              <input
                type="file"
                accept=".csv,.xlsx,.xls,.json"
                disabled={bg.importProgress.running}
                onChange={handleSpreadsheetSelect}
                className="hidden"
              />
            </label>
          </div>

          {bg.importProgress.running && (
            <div className="space-y-2 rounded-xl border border-blue-200 bg-blue-50 p-3.5 dark:border-blue-900 dark:bg-blue-950/40">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-blue-800 dark:text-blue-200">
                <span className="flex items-center gap-2 min-w-0 truncate">
                  <RefreshCw className="h-3.5 w-3.5 animate-spin shrink-0" />
                  <span className="truncate">{bg.importProgress.statusText}</span>
                </span>
                <span className="font-mono-tabular shrink-0">
                  {toDisplayDigits(
                    Math.min(
                      100,
                      Math.round(
                        (bg.importProgress.currentChunk /
                          Math.max(1, bg.importProgress.totalChunks)) *
                          100
                      )
                    ),
                    lang
                  )}
                  %
                </span>
              </div>
              <div className="h-2 w-full rounded-full bg-blue-200 dark:bg-blue-900 overflow-hidden">
                <div
                  className="h-full bg-blue-700 transition-all duration-300"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round(
                        (bg.importProgress.currentChunk /
                          Math.max(1, bg.importProgress.totalChunks)) *
                          100
                      )
                    )}%`,
                  }}
                />
              </div>
            </div>
          )}

          {bg.previewRows.length > 0 && (
            <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs font-semibold">
                  {bg.importFileName} · {toDisplayDigits(bg.previewRows.length, lang)}{' '}
                  {lang === 'bn' ? 'টি সারি পাওয়া গেছে' : 'rows parsed'}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={bg.importDatasetName}
                    onChange={(e) => setImportDatasetName(e.target.value)}
                    placeholder="Dataset Name"
                    className="rounded-xl border border-slate-300 px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                  <button
                    type="button"
                    disabled={bg.importProgress.running}
                    onClick={() => void startSpreadsheetImportJob(lang)}
                    className="rounded-xl bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-60 cursor-pointer"
                  >
                    {bg.importProgress.running
                      ? bg.importProgress.statusText || t.common.loading
                      : lang === 'bn'
                        ? 'ইমপোর্ট শুরু করুন'
                        : 'Confirm & Import'}
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 dark:bg-slate-800">
                    <tr>
                      <th className="p-2.5">#</th>
                      <th className="p-2.5">{t.search.voterName}</th>
                      <th className="p-2.5">{t.detail.voterNo}</th>
                      <th className="p-2.5">{t.detail.fatherName}</th>
                      <th className="p-2.5">{t.search.selectArea}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {bg.previewRows.slice(0, 8).map((r, idx) => (
                      <tr key={idx}>
                        <td className="p-2.5 font-mono-tabular">
                          {String(r.serialNo || idx + 1)}
                        </td>
                        <td className="p-2.5 font-semibold">
                          {String(r.voterNameBn || '—')}
                        </td>
                        <td className="p-2.5 font-mono-tabular">
                          {String(r.voterNo || '—')}
                        </td>
                        <td className="p-2.5">{String(r.fatherName || '—')}</td>
                        <td className="p-2.5">{String(r.area || '—')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {bg.importResult && (
            <div className="rounded-xl border border-blue-200 bg-blue-50 p-4 text-xs space-y-1 dark:border-blue-900 dark:bg-blue-950/40">
              <p className="font-bold text-blue-900 dark:text-blue-200">
                {bg.importResult.fileName} —{' '}
                {lang === 'bn' ? 'ইমপোর্ট রিপোর্ট' : 'Import Report'}
              </p>
              <p>
                Inserted: {bg.importResult.insertedRows} · Duplicates skipped:{' '}
                {bg.importResult.duplicateRows} · Errors:{' '}
                {bg.importResult.errorRows}
              </p>
            </div>
          )}

          <div className="border-t border-slate-200 pt-4 dark:border-slate-800">
            <h3 className="text-xs font-bold text-slate-700 dark:text-slate-300 mb-2">
              {lang === 'bn'
                ? 'আপলোডকৃত ফাইল ও ইমপোর্ট ইতিহাস (ক্লাউড ও লোকাল):'
                : 'Uploaded Files & Import History (Cloud & Local):'}
            </h3>
            <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {bg.batches.map((b) => {
                const preserved = bg.uploadedFiles.find(
                  (f) => f.batchId === b.id || f.fileName === b.fileName
                );
                const matchingDataset = bg.datasets.find((d) => d.id === b.datasetId);
                const matchingCloud = bg.cloudFiles.find(
                  (cf) =>
                    matchingDataset?.version === `cloud:${cf.fileId.slice(0, 40)}` ||
                    cf.fileName === b.fileName
                );
                return (
                  <div
                    key={b.id}
                    className="py-2.5 flex flex-wrap items-center justify-between gap-2"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-semibold break-all">{b.fileName}</span>{' '}
                      <span className="text-slate-500">({b.format})</span>
                      {matchingCloud && (
                        <span className="ml-1.5 inline-flex items-center gap-1 text-[11px] text-blue-700 dark:text-blue-300 font-semibold">
                          · <Cloud className="h-3 w-3" />{' '}
                          {lang === 'bn' ? 'ক্লাউড' : 'Cloud'}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <span className="font-mono-tabular text-slate-600 dark:text-slate-300">
                        +{b.insertedRows} / dup {b.duplicateRows} / err {b.errorRows}
                      </span>
                      {(preserved || matchingCloud) && (
                        <button
                          type="button"
                          disabled={
                            downloadingFileId === (preserved?.id || matchingCloud?.fileId)
                          }
                          onClick={() =>
                            matchingCloud
                              ? void handleDownloadCloudEntry(matchingCloud)
                              : preserved
                                ? void handleDownloadPreservedFile(preserved.id)
                                : undefined
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
                        >
                          <Download className="h-3 w-3" />
                          <span>{lang === 'bn' ? 'ফাইল' : 'File'}</span>
                        </button>
                      )}
                      {b.datasetId && onOpenDatasetRecords && (
                        <button
                          type="button"
                          onClick={() => onOpenDatasetRecords(b.datasetId!)}
                          className="inline-flex items-center gap-1 rounded-lg bg-blue-700 px-2 py-1 text-[11px] font-semibold text-white hover:bg-blue-800 cursor-pointer"
                        >
                          <span>{lang === 'bn' ? 'তালিকা' : 'Records'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {subTab === 'datasets' && isAdmin && (
        <div className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 space-y-4">
          <h2 className="text-base font-bold text-slate-900 dark:text-white">
            {lang === 'bn'
              ? 'অনুমোদিত ডেটাসেট, ভার্সন ও অফলাইন অনুমোদন'
              : 'Authorized Datasets, Versions & Offline Approval'}
          </h2>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {bg.datasets.map((ds) => (
              <div
                key={ds.id}
                className="py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
              >
                <div>
                  <p className="text-sm font-bold text-slate-900 dark:text-white">
                    {ds.name}
                  </p>
                  <p className="text-xs text-slate-500 mt-0.5 font-mono-tabular">
                    {ds.district} · {ds.upazila} · {ds.unionMunicipality} ·{' '}
                    {lang === 'bn' ? 'ওয়ার্ড' : 'Ward'} {ds.wardNo} ·{' '}
                    {toDisplayDigits(ds.recordCount, lang)}{' '}
                    {lang === 'bn' ? 'রেকর্ড' : 'records'} · {ds.version}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() =>
                      handleToggleDatasetField(ds, {
                        offlineAllowed: !ds.offlineAllowed,
                      })
                    }
                    className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 font-semibold cursor-pointer ${
                      ds.offlineAllowed
                        ? 'border-blue-700 bg-blue-50 text-blue-800 dark:bg-blue-950 dark:text-blue-300'
                        : 'border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <HardDriveDownload className="h-3.5 w-3.5" />
                    <span>
                      {ds.offlineAllowed
                        ? lang === 'bn'
                          ? 'অফলাইন অনুমোদিত'
                          : 'Offline Approved'
                        : lang === 'bn'
                          ? 'অফলাইন অনুমোদন দিন'
                          : 'Approve Offline'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      handleToggleDatasetField(ds, { isActive: !ds.isActive })
                    }
                    className="rounded-xl border border-slate-200 px-3 py-1.5 font-semibold dark:border-slate-700 cursor-pointer"
                  >
                    {ds.isActive
                      ? lang === 'bn'
                        ? 'সক্রিয়'
                        : 'Active'
                      : lang === 'bn'
                        ? 'নিষ্ক্রিয়'
                        : 'Inactive'}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleBackupDataset(ds)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3 py-1.5 font-semibold text-white hover:bg-slate-800 dark:bg-blue-700 cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>{lang === 'bn' ? 'ব্যাকআপ' : 'Backup'}</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
