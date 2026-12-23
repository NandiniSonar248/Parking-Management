import React, { useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Upload, FileText, Image as ImageIcon, Film, Music, Eye, AlertTriangle } from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { db, type LocalFileMetadata } from '../../db/dexie';
import { assembleLocalFileBlob, stageOfflineFile } from '../../db/offlineMutations';
import { apiUrl, getDeviceCredentials, getStoredAuth } from '../../api/client';
import { syncEngine } from '../../sync/syncEngine';
import { Badge, Button, Card, CardContent, CardHeader, Select, SyncStatePill } from '../../components/ui';

// Use locally bundled PDF.js worker so offline PDF viewing works with zero CDN calls
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export function FilesPage() {
  const [vehicleId, setVehicleId] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<LocalFileMetadata | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const vehicles = useLiveQuery(() => db.vehicles.toArray(), [], []);
  const sessions = useLiveQuery(() => db.parkingSessions.orderBy('entryTime').reverse().toArray(), [], []);
  const files = useLiveQuery(() => db.files.orderBy('createdAt').reverse().toArray(), [], []);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const staged = await stageOfflineFile(file, {
        vehicleId: vehicleId || undefined,
        sessionId: sessionId || undefined,
      });
      setStatusMsg(
        `Saved on device (${staged.totalChunks} chunk(s)). Uploading & syncing automatically…`
      );
      await syncEngine.runSyncCycle(true);
      if (syncEngine.getState().localServerReachable) {
        setStatusMsg(`Uploaded & synchronized (${staged.originalName}).`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to stage file');
    } finally {
      e.target.value = '';
    }
  }

  async function handlePreview(fileMeta: LocalFileMetadata) {
    setErrorMsg(null);
    setPreviewText(null);
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
    }

    let blob = await assembleLocalFileBlob(fileMeta.id);

    // If not cached on this device yet, try fetching from Local Server
    if (!blob) {
      try {
        const auth = await getStoredAuth();
        const device = await getDeviceCredentials();
        const res = await fetch(apiUrl(`/api/v1/files/${fileMeta.id}/content`), {
          headers: {
            ...(auth ? { authorization: `Bearer ${auth.accessToken}` } : {}),
            ...(device
              ? { 'x-device-code': device.deviceCode, 'x-device-secret': device.deviceSecret }
              : {}),
          },
        });
        if (!res.ok) {
          throw new Error('File has not been downloaded/synchronized to this device yet.');
        }
        blob = await res.blob();
      } catch (err) {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'File is not available offline on this device.'
        );
        return;
      }
    }

    setPreviewFile(fileMeta);
    const url = URL.createObjectURL(blob);
    setPreviewUrl(url);

    if (fileMeta.mimeType.startsWith('text/') || fileMeta.mimeType === 'application/json') {
      setPreviewText(await blob.text());
    } else if (fileMeta.mimeType === 'application/pdf') {
      const arrayBuf = await blob.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: arrayBuf }).promise;
      const page = await pdf.getPage(1);
      const viewport = page.getViewport({ scale: 1.3 });
      const canvas = pdfCanvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        canvas.height = viewport.height;
        canvas.width = viewport.width;
        if (ctx) {
          await page.render({ canvasContext: ctx, viewport }).promise;
        }
      }
    }
  }

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-bold text-slate-900">Offline File & Media Vault</h2>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-1">
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Upload className="h-4 w-4 text-teal-700" /> Upload File Offline
            </h3>
            <p className="text-xs text-slate-500">
              Images, PDF, DOCX, XLSX, TXT/CSV/JSON, Audio (MP3, WAV, AAC, M4A, OGG, WEBM), Video (MP4, WEBM) · SHA-256 verified & chunked
            </p>
          </CardHeader>
          <CardContent className="space-y-3">
            {statusMsg && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                {statusMsg}
              </div>
            )}
            {errorMsg && (
              <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                {errorMsg}
              </div>
            )}

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Attach to Vehicle (Optional)</label>
              <Select value={vehicleId} onChange={(e) => setVehicleId(e.target.value)}>
                <option value="">None</option>
                {vehicles.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.registrationNumber} ({v.ownerName})
                  </option>
                ))}
              </Select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Attach to Session (Optional)</label>
              <Select value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
                <option value="">None</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.sessionCode} · {s.registrationNumber}
                  </option>
                ))}
              </Select>
            </div>

            <label className="flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed border-stone-300 bg-stone-50 p-6 text-center hover:border-teal-500">
              <Upload className="mb-2 h-6 w-6 text-slate-400" />
              <span className="text-xs font-medium text-slate-700">Choose file to stage offline</span>
              <span className="mt-1 text-[11px] text-slate-400">Max 250 MB · Auto-resumable chunks</span>
              <input
                type="file"
                className="hidden"
                accept=".jpg,.jpeg,.png,.webp,.pdf,.docx,.xlsx,.txt,.csv,.json,.mp3,.wav,.aac,.m4a,.ogg,.mp4,.webm"
                onChange={handleFileSelect}
              />
            </label>
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <h3 className="text-sm font-semibold text-slate-800">Stored & Staged Files ({files.length})</h3>
          </CardHeader>
          <CardContent>
            {files.length === 0 ? (
              <p className="py-8 text-center text-sm text-slate-500">No files uploaded yet.</p>
            ) : (
              <div className="space-y-2 text-xs">
                {files.map((f) => (
                  <div key={f.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3">
                    <div className="flex items-center gap-2.5">
                      {f.mimeType.startsWith('image/') ? (
                        <ImageIcon className="h-4 w-4 text-teal-600" />
                      ) : f.mimeType.startsWith('audio/') ? (
                        <Music className="h-4 w-4 text-amber-600" />
                      ) : f.mimeType.startsWith('video/') ? (
                        <Film className="h-4 w-4 text-purple-600" />
                      ) : (
                        <FileText className="h-4 w-4 text-slate-600" />
                      )}
                      <div>
                        <p className="font-semibold text-slate-900">{f.originalName}</p>
                        <p className="font-mono text-[10px] text-slate-500">
                          {(f.sizeBytes / 1024).toFixed(1)} KB · Chunks {f.uploadedChunks}/{f.totalChunks} · SHA{' '}
                          {f.sha256Checksum.slice(0, 10)}…
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge tone={f.hasLocalBlob ? 'info' : 'neutral'}>
                        {f.hasLocalBlob ? 'Available Offline' : 'Server Only'}
                      </Badge>
                      <SyncStatePill status={f.syncStatus} />
                      <Button size="sm" variant="outline" onClick={() => void handlePreview(f)}>
                        <Eye className="h-3.5 w-3.5" /> Preview
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Offline Preview Panel */}
      {previewFile && previewUrl && (
        <Card>
          <CardHeader className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Offline Preview: {previewFile.originalName}</h3>
              <p className="text-xs text-slate-500">{previewFile.mimeType}</p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => setPreviewFile(null)}>
              Close Preview
            </Button>
          </CardHeader>
          <CardContent className="flex flex-col items-center">
            {previewFile.mimeType.startsWith('image/') && (
              <img src={previewUrl} alt={previewFile.originalName} className="max-h-96 rounded border" />
            )}
            {previewFile.mimeType.startsWith('audio/') && (
              <audio src={previewUrl} controls className="w-full max-w-2xl" />
            )}
            {previewFile.mimeType.startsWith('video/') && (
              <video src={previewUrl} controls className="max-h-96 w-full max-w-2xl rounded border bg-black" />
            )}
            {previewFile.mimeType === 'application/pdf' && (
              <canvas ref={pdfCanvasRef} className="max-w-full rounded border shadow-sm" />
            )}
            {previewText !== null && (
              <pre className="max-h-96 w-full overflow-auto rounded border bg-slate-50 p-3 font-mono text-xs">
                {previewText}
              </pre>
            )}
            {!previewFile.mimeType.startsWith('image/') &&
              !previewFile.mimeType.startsWith('audio/') &&
              !previewFile.mimeType.startsWith('video/') &&
              previewFile.mimeType !== 'application/pdf' &&
              previewText === null && (
                <a
                  href={previewUrl}
                  download={previewFile.originalName}
                  className="text-sm font-medium text-teal-700 underline"
                >
                  Download {previewFile.originalName}
                </a>
              )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
