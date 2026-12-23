import React, { useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { CreditCard, Printer, CheckCircle2, AlertCircle, Search } from 'lucide-react';
import { db } from '../../db/dexie';
import { recordOfflinePayment } from '../../db/offlineMutations';
import { syncEngine } from '../../sync/syncEngine';
import { Badge, Button, Card, CardContent, CardHeader, Input, Pagination, Select, SyncStatePill } from '../../components/ui';

export function PaymentsPage() {
  const [sessionId, setSessionId] = useState('');
  const [method, setMethod] = useState<
    'CASH' | 'OFFLINE_CARD_TERMINAL' | 'OFFLINE_UPI_MANUAL' | 'CORPORATE_VOUCHER' | 'ONLINE_GATEWAY'
  >('CASH');
  const [amount, setAmount] = useState('');
  const [extRef, setExtRef] = useState('');
  const [notes, setNotes] = useState('');
  const [onlyOutstanding, setOnlyOutstanding] = useState(false);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 5;
  const [feedback, setFeedback] = useState<string | null>(null);
  const [receiptPaymentId, setReceiptPaymentId] = useState<string | null>(null);

  const sessions = useLiveQuery(() => db.parkingSessions.orderBy('entryTime').reverse().toArray(), [], []);
  const payments = useLiveQuery(() => db.payments.orderBy('updatedAt').reverse().toArray(), [], []);
  const transactions = useLiveQuery(() => db.paymentTransactions.orderBy('recordedAt').reverse().toArray(), [], []);

  const sessionMap = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);

  const filteredPayments = useMemo(() => {
    const q = search.trim().toLowerCase();
    return payments.filter((p) => {
      if (onlyOutstanding && !['UNPAID', 'PARTIALLY_PAID', 'OVERDUE'].includes(p.paymentStatus)) {
        return false;
      }
      if (!q) return true;
      const sess = sessionMap.get(p.sessionId);
      return (
        p.receiptNumber.toLowerCase().includes(q) ||
        (sess?.registrationNumber.toLowerCase().includes(q) ?? false) ||
        (sess?.slotNumber.toLowerCase().includes(q) ?? false)
      );
    });
  }, [payments, onlyOutstanding, search, sessionMap]);

  const totalPages = Math.max(1, Math.ceil(filteredPayments.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedPayments = filteredPayments.slice((safePage - 1) * pageSize, safePage * pageSize);

  const receiptPayment = payments.find((p) => p.id === receiptPaymentId) ?? null;
  const receiptTxs = receiptPayment
    ? transactions.filter((t) => t.paymentId === receiptPayment.id)
    : [];

  async function handlePaymentSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    try {
      const numericAmount = Number(amount);
      if (!sessionId || !Number.isFinite(numericAmount) || numericAmount <= 0) {
        throw new Error('Select a parking session and enter a positive amount.');
      }

      await recordOfflinePayment({
        sessionId,
        method,
        amount: numericAmount,
        externalReference: extRef.trim() || undefined,
        notes: notes.trim() || undefined,
      });

      await syncEngine.runSyncCycle(true);
      const syncedNow = syncEngine.getState().localServerReachable;
      setFeedback(
        syncedNow
          ? 'Payment recorded on local server (awaiting verification).'
          : 'Payment saved on this device — will sync automatically when connected.'
      );
      setAmount('');
      setExtRef('');
      setNotes('');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Failed to record payment');
    }
  }

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-bold text-slate-900">Offline Payments, Verification & Receipts</h2>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-1">
          <CardHeader>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <CreditCard className="h-4 w-4 text-emerald-600" /> Record Payment
            </h3>
            <p className="text-xs text-slate-500">
              Offline payments remain RECORDED_LOCALLY until verified
            </p>
          </CardHeader>
          <CardContent>
            <form onSubmit={handlePaymentSubmit} className="space-y-3">
              {feedback && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                  {feedback}
                </div>
              )}

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Parking Session *</label>
                <Select value={sessionId} onChange={(e) => setSessionId(e.target.value)} required>
                  <option value="">Select session…</option>
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.sessionCode} · {s.registrationNumber} ({s.paymentStatus})
                    </option>
                  ))}
                </Select>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Method *</label>
                <Select
                  value={method}
                  onChange={(e) => setMethod(e.target.value as typeof method)}
                >
                  <option value="CASH">Cash</option>
                  <option value="OFFLINE_CARD_TERMINAL">Offline Card Terminal</option>
                  <option value="OFFLINE_UPI_MANUAL">Manual UPI Reference</option>
                  <option value="CORPORATE_VOUCHER">Corporate Voucher</option>
                  <option value="ONLINE_GATEWAY">Online Gateway (Unverified Offline)</option>
                </Select>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Amount (₹) *</label>
                <Input
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="50.00"
                  required
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">External / Slip Reference</label>
                <Input
                  value={extRef}
                  onChange={(e) => setExtRef(e.target.value)}
                  placeholder="POS slip # or UPI ref"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Notes</label>
                <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional notes" />
              </div>

              <Button type="submit" className="w-full">
                Record Payment Locally
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-800">
                Payment Ledger ({filteredPayments.length})
              </h3>
              <label className="flex items-center gap-2 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={onlyOutstanding}
                  onChange={(e) => {
                    setOnlyOutstanding(e.target.checked);
                    setPage(1);
                  }}
                />
                Outstanding Only
              </label>
            </div>
            <div className="relative mt-3">
              <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
              <Input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
                placeholder="Search receipt #, vehicle plate, or slot…"
                className="pl-9"
              />
            </div>
          </CardHeader>
          <CardContent>
            {pagedPayments.length === 0 ? (
              <p className="py-6 text-center text-sm text-slate-500">No payment records found.</p>
            ) : (
              <div className="space-y-3">
                {pagedPayments.map((p) => {
                  const sess = sessionMap.get(p.sessionId);
                  const pTxs = transactions.filter((t) => t.paymentId === p.id);
                  return (
                    <div key={p.id} className="rounded-lg border border-slate-200 p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-mono font-bold text-slate-900">{p.receiptNumber}</span>
                          {sess && (
                            <span className="ml-2 text-slate-600">
                              {sess.registrationNumber} · Slot {sess.slotNumber}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge tone={p.paymentStatus === 'PAID' ? 'success' : 'warning'}>
                            {p.paymentStatus}
                          </Badge>
                          <SyncStatePill status={p.syncStatus} />
                          <Button size="sm" variant="outline" onClick={() => setReceiptPaymentId(p.id)}>
                            <Printer className="h-3.5 w-3.5" /> Receipt
                          </Button>
                        </div>
                      </div>

                      <div className="mt-2 flex flex-wrap gap-4 text-slate-600">
                        <span>Due: ₹{Number(p.amountDue ?? 0).toFixed(2)}</span>
                        <span>Paid: ₹{Number(p.amountPaid ?? 0).toFixed(2)}</span>
                        <span>Refunded: ₹{Number(p.amountRefunded ?? 0).toFixed(2)}</span>
                      </div>

                      {pTxs.length > 0 && (
                        <div className="mt-2 space-y-1 border-t border-slate-100 pt-2">
                          {pTxs.map((t) => (
                            <div key={t.id} className="flex flex-wrap items-center justify-between text-[11px]">
                              <span>
                                {t.transactionType} · {t.method} · ₹{Number(t.amount ?? 0).toFixed(2)}
                                {t.externalReference ? ` (Ref: ${t.externalReference})` : ''}
                              </span>
                              <span className="flex items-center gap-1">
                                {t.verificationState === 'VERIFIED' ? (
                                  <Badge tone="success">
                                    <CheckCircle2 className="mr-1 h-3 w-3" /> VERIFIED
                                  </Badge>
                                ) : (
                                  <Badge tone="warning">
                                    <AlertCircle className="mr-1 h-3 w-3" /> Recorded Locally
                                  </Badge>
                                )}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <Pagination
              page={safePage}
              pageSize={pageSize}
              totalItems={filteredPayments.length}
              onPageChange={setPage}
            />
          </CardContent>
        </Card>
      </div>

      {receiptPayment && (
        <Card className="mx-auto max-w-md border-slate-300">
          <CardHeader className="text-center">
            <h4 className="text-sm font-bold">Parking Payment Receipt</h4>
            <p className="font-mono text-xs text-slate-500">{receiptPayment.receiptNumber}</p>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            <div className="flex justify-between">
              <span>Status:</span>
              <span className="font-semibold">{receiptPayment.paymentStatus}</span>
            </div>
            <div className="flex justify-between">
              <span>Amount Due:</span>
              <span>₹{Number(receiptPayment.amountDue ?? 0).toFixed(2)}</span>
            </div>
            <div className="flex justify-between">
              <span>Amount Paid:</span>
              <span className="font-bold">₹{Number(receiptPayment.amountPaid ?? 0).toFixed(2)}</span>
            </div>
            {receiptTxs.map((t) => (
              <div key={t.id} className="border-t border-slate-100 pt-1 text-[11px] text-slate-600">
                {t.method}: ₹{Number(t.amount ?? 0).toFixed(2)} (
                {t.verificationState === 'VERIFIED' ? 'Verified' : 'Recorded Locally'})
              </div>
            ))}
            <div className="no-print mt-3 flex justify-center gap-2">
              <Button size="sm" onClick={() => window.print()}>
                Print Receipt
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setReceiptPaymentId(null)}>
                Close
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
