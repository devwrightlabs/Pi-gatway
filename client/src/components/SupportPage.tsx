import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createFeedbackPostApi,
  createSupportTicketApi,
  getSupportTicketApi,
  isLoggedIn,
  listLedger,
  listFeedbackPostsApi,
  listSupportTicketsApi,
  replySupportTicketApi,
  voteFeedbackPostApi,
  type FeedbackPostItem,
  type SupportCategory,
  type SupportTicketItem,
  type SupportTicketMessage,
} from '../api';
import { SiteFooter, ariaCurrentPage } from './SitePages';

const LOCAL_TICKETS_KEY = 'pegpay_support_ticket_ids';
const LOCAL_VOTER_KEY = 'pegpay_feedback_voter_key';

function getOrCreateVoterKey(): string {
  try {
    const existing = window.localStorage.getItem(LOCAL_VOTER_KEY);
    if (existing) return existing;
    const next = 'anon_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    window.localStorage.setItem(LOCAL_VOTER_KEY, next);
    return next;
  } catch {
    return 'anon_session';
  }
}

function loadLocalTicketIds(): string[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_TICKETS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveLocalTicketId(id: string): void {
  try {
    const cur = loadLocalTicketIds();
    if (!cur.includes(id)) {
      window.localStorage.setItem(LOCAL_TICKETS_KEY, JSON.stringify([id, ...cur].slice(0, 20)));
    }
  } catch { /* ignore */ }
}

const CATEGORIES: Array<{ id: SupportCategory; label: string }> = [
  { id: 'payment_issue', label: 'Payment issue' },
  { id: 'bug_report', label: 'Bug report' },
  { id: 'feature_request', label: 'Feature request' },
  { id: 'account_api_help', label: 'Account / API key help' },
];

const TICKET_STATUS_BADGE: Record<SupportTicketItem['status'], { label: string; cls: string }> = {
  open: { label: 'Open', cls: 'bg-[#FEF3C7] text-[#92400E]' },
  in_review: { label: 'In Review', cls: 'bg-[#E0F2FE] text-[#0369A1]' },
  resolved: { label: 'Fixed / Shipped', cls: 'bg-[#ECFDF5] text-[#047857]' },
};

const FEEDBACK_STATUS_BADGE: Record<FeedbackPostItem['status'], { label: string; cls: string }> = {
  planned: { label: 'Planned', cls: 'bg-[#F1F5F9] text-[#475569]' },
  building: { label: 'Building', cls: 'bg-[#FEF3C7] text-[#92400E]' },
  live: { label: 'Live', cls: 'bg-[#ECFDF5] text-[#047857]' },
};

export const SupportPage: React.FC<{
  piUsername?: string | null;
  mode?: 'test' | 'live';
}> = ({ piUsername = null, mode = 'test' }) => {
  const initialParams = useMemo(() => {
    const sp = new URLSearchParams(window.location.search);
    const cat = sp.get('category') as SupportCategory | null;
    const validCat: SupportCategory =
      cat && CATEGORIES.some((c) => c.id === cat) ? cat : 'payment_issue';
    const chargeId = sp.get('chargeId') ?? '';
    const errCode = sp.get('error') ?? '';
    const initialTab: 'new' | 'tickets' | 'feedback' = sp.get('tab') === 'tickets' ? 'tickets' : sp.get('tab') === 'feedback' ? 'feedback' : 'new';
    return { validCat, chargeId, errCode, initialTab };
  }, []);

  const [tab, setTab] = useState<'new' | 'tickets' | 'feedback'>(initialParams.initialTab);
  const [category, setCategory] = useState<SupportCategory>(initialParams.validCat);
  const [subject, setSubject] = useState(
    initialParams.errCode
      ? `Help with ${initialParams.errCode}`
      : initialParams.chargeId
        ? `Payment question (${initialParams.chargeId.slice(0, 8)})`
        : '',
  );
  const [body, setBody] = useState('');
  const [linkedChargeId, setLinkedChargeId] = useState(initialParams.chargeId);
  const [recentCharges, setRecentCharges] = useState<Array<{ id: string; usdAmount: number; status: string }>>([]);
  const [attachmentData, setAttachmentData] = useState<string | null>(null);
  const [attachmentName, setAttachmentName] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<'subject' | 'body' | null>(null);
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [createdBanner, setCreatedBanner] = useState<string | null>(null);

  // My Tickets state
  const [tickets, setTickets] = useState<SupportTicketItem[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [messagesByTicket, setMessagesByTicket] = useState<Record<string, SupportTicketMessage[]>>({});
  const [replyDraft, setReplyDraft] = useState('');
  const [replyBusy, setReplyBusy] = useState(false);

  // Feature Board state
  const [posts, setPosts] = useState<FeedbackPostItem[]>([]);
  const [fbTitle, setFbTitle] = useState('');
  const [fbDesc, setFbDesc] = useState('');
  const [fbError, setFbError] = useState<string | null>(null);
  const [fbBusy, setFbBusy] = useState(false);

  const voterKey = useMemo(() => getOrCreateVoterKey(), []);

  const loadTickets = useCallback(async () => {
    try {
      const res = await listSupportTicketsApi(loadLocalTicketIds());
      setTickets(res.tickets ?? []);
    } catch { /* ignore */ }
  }, []);

  const loadFeedback = useCallback(async () => {
    try {
      const res = await listFeedbackPostsApi(voterKey);
      setPosts(res.posts ?? []);
    } catch { /* ignore */ }
  }, [voterKey]);

  useEffect(() => {
    void loadTickets();
    void loadFeedback();
    if (isLoggedIn()) {
      listLedger({})
        .then((res) => {
          setRecentCharges(
            (res.entries ?? []).slice(0, 10).map((c) => ({
              id: c.id,
              usdAmount: c.usd_amount,
              status: c.status,
            })),
          );
        })
        .catch(() => {});
    }
  }, [loadTickets, loadFeedback]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setFormError(null);
    const file = e.target.files?.[0];
    if (!file) {
      setAttachmentData(null);
      setAttachmentName(null);
      return;
    }
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setFormError('Screenshot must be a PNG, JPEG, or WebP image.');
      return;
    }
    if (file.size > 250 * 1024) {
      setFormError('Screenshot must be 250KB or smaller.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setAttachmentData(reader.result);
        setAttachmentName(file.name);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSubmitTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setInvalidField(null);
    setCreatedBanner(null);
    if (subject.trim().length < 3) {
      setFormError('Please enter a short subject (at least 3 characters).');
      setInvalidField('subject');
      subjectRef.current?.focus();
      return;
    }
    if (body.trim().length < 5) {
      setFormError('Please describe what happened (at least 5 characters).');
      setInvalidField('body');
      bodyRef.current?.focus();
      return;
    }
    setSubmitting(true);
    try {
      const res = await createSupportTicketApi({
        app: 'pegpay',
        category,
        subject: subject.trim(),
        body: body.trim(),
        linkedChargeId: linkedChargeId.trim() || null,
        attachmentData,
        context: {
          app: 'pegpay',
          version: 'cycle3-p1',
          route: window.location.pathname,
          piUsername,
          viewport: `${window.innerWidth}x${window.innerHeight}`,
          mode,
          ...(initialParams.errCode ? { errorCode: initialParams.errCode } : {}),
        },
      });
      saveLocalTicketId(res.ticket.id);
      setCreatedBanner(`Ticket ${res.ticket.id} submitted. We'll follow up right here in My tickets.`);
      setSubject('');
      setBody('');
      setAttachmentData(null);
      setAttachmentName(null);
      await loadTickets();
      setTab('tickets');
      setExpandedId(res.ticket.id);
      setMessagesByTicket((prev) => ({ ...prev, [res.ticket.id]: [res.initialMessage] }));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not submit ticket.');
    } finally {
      setSubmitting(false);
    }
  };

  const openThread = async (ticketId: string) => {
    if (expandedId === ticketId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(ticketId);
    try {
      const res = await getSupportTicketApi(ticketId);
      setMessagesByTicket((prev) => ({ ...prev, [ticketId]: res.messages }));
    } catch { /* ignore */ }
  };

  const handleSendReply = async (ticketId: string) => {
    if (!replyDraft.trim()) return;
    setReplyBusy(true);
    try {
      const res = await replySupportTicketApi(ticketId, replyDraft.trim());
      setMessagesByTicket((prev) => ({
        ...prev,
        [ticketId]: [...(prev[ticketId] ?? []), res.message],
      }));
      setReplyDraft('');
    } finally {
      setReplyBusy(false);
    }
  };

  const handleCreateFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    setFbError(null);
    if (fbTitle.trim().length < 3 || fbDesc.trim().length < 5) {
      setFbError('Enter a short title and description for your request.');
      return;
    }
    setFbBusy(true);
    try {
      await createFeedbackPostApi({ title: fbTitle.trim(), description: fbDesc.trim(), voterKey });
      setFbTitle('');
      setFbDesc('');
      await loadFeedback();
    } catch (err) {
      setFbError(err instanceof Error ? err.message : 'Could not post feature request.');
    } finally {
      setFbBusy(false);
    }
  };

  const handleToggleVote = async (postId: string) => {
    try {
      const res = await voteFeedbackPostApi(postId, voterKey);
      setPosts((prev) => prev.map((p) => (p.id === postId ? res.post : p)));
    } catch { /* ignore */ }
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A] flex flex-col">
      <div className="w-full max-w-[430px] mx-auto px-4 pt-3 pb-8 flex-1 flex flex-col">
        <header className="flex items-center justify-between min-h-[48px] mb-3">
          <a href="/" aria-current={ariaCurrentPage('/')} className="inline-flex items-center gap-2 min-h-[44px] text-[17px] font-bold text-[#0F172A]">
            <img src="/pegpay-logo-64.png" alt="PegPay" className="w-[30px] h-[30px] rounded-lg object-cover" />
            <span>PegPay</span>
          </a>
          <a href="/" aria-current={ariaCurrentPage('/')} className="inline-flex items-center min-h-[44px] px-2 text-[14px] font-semibold text-[#0F6B70]">
            ← Back
          </a>
        </header>

        <main id="main" tabIndex={-1} className="focus:outline-none flex-1">
        <div className="mb-4">
          <h1 className="text-[24px] font-bold text-[#0F172A] leading-tight">Help &amp; feedback</h1>
          <p className="text-[14px] text-[#475569] mt-1">
            Get fast help on a Pi payment, report a bug, or upvote what we build next.
          </p>
        </div>

        {/* 3-tab mobile switcher */}
        <div role="tablist" aria-label="Support sections" className="grid grid-cols-3 gap-1.5 bg-[#E2E8F0]/60 p-1 rounded-2xl mb-4">
          {(
            [
              ['new', 'New ticket'],
              ['tickets', `My tickets (${tickets.length})`],
              ['feedback', 'Feature board'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`support-tab-${id}`}
              aria-controls={`support-panel-${id}`}
              aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => setTab(id)}
              className={`min-h-[44px] rounded-xl text-[13px] font-semibold transition px-2 ${
                tab === id
                  ? 'bg-white text-[#0F172A] shadow-sm'
                  : 'text-[#475569] hover:text-[#0F172A]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {createdBanner && (
          <div className="mb-3 rounded-2xl bg-[#ECFDF5] border border-[#A7F3D0] px-4 py-3 text-[13px] font-medium text-[#065F46]">
            {createdBanner}
          </div>
        )}

        {/* TAB 1: NEW TICKET */}
        <div
          role="tabpanel"
          id="support-panel-new"
          aria-labelledby="support-tab-new"
          hidden={tab !== 'new'}
          tabIndex={0}
        >
          <form onSubmit={handleSubmitTicket} className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-4">
            <div>
              <p className="text-[13px] font-semibold text-[#0F172A] mb-2">What do you need help with?</p>
              <div className="grid grid-cols-2 auto-rows-fr gap-2">
                {CATEGORIES.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setCategory(c.id)}
                    className={`h-full min-h-[52px] px-3 py-2 flex items-center rounded-xl border text-[13px] font-semibold text-left transition ${
                      category === c.id
                        ? 'bg-[#F5EFE6] border-[#0F6B70] text-[#0F172A]'
                        : 'bg-white border-[#E2E8F0] text-[#475569]'
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label htmlFor="sup-subject" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Subject
              </label>
              <input
                ref={subjectRef}
                id="sup-subject"
                type="text"
                value={subject}
                onChange={(e) => {
                  setSubject(e.target.value);
                  if (invalidField === 'subject') {
                    setInvalidField(null);
                    setFormError(null);
                  }
                }}
                aria-invalid={invalidField === 'subject' ? true : undefined}
                aria-describedby={invalidField === 'subject' ? 'support-form-error' : undefined}
                placeholder="e.g. Buyer payment still syncing"
                className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] text-[#0F172A] bg-white"
              />
            </div>

            <div>
              <label htmlFor="sup-body" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Details
              </label>
              <textarea
                ref={bodyRef}
                id="sup-body"
                rows={4}
                value={body}
                onChange={(e) => {
                  setBody(e.target.value);
                  if (invalidField === 'body') {
                    setInvalidField(null);
                    setFormError(null);
                  }
                }}
                aria-invalid={invalidField === 'body' ? true : undefined}
                aria-describedby={invalidField === 'body' ? 'support-form-error' : undefined}
                placeholder="Tell us what happened and what you expected..."
                className="w-full px-3 py-2.5 rounded-xl border border-[#CBD5E1] text-[15px] text-[#0F172A] bg-white"
              />
            </div>

            <div>
              <label htmlFor="sup-charge" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Linked payment / charge ID (optional)
              </label>
              {recentCharges.length > 0 ? (
                <select
                  id="sup-charge"
                  value={linkedChargeId}
                  onChange={(e) => setLinkedChargeId(e.target.value)}
                  className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] text-[#0F172A] bg-white"
                >
                  <option value="">None selected</option>
                  {recentCharges.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.id.slice(0, 12)} · ${c.usdAmount.toFixed(2)} ({c.status})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="sup-charge"
                  type="text"
                  value={linkedChargeId}
                  onChange={(e) => setLinkedChargeId(e.target.value)}
                  placeholder="Optional charge or receipt ID"
                  className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] text-[#0F172A] bg-white"
                />
              )}
            </div>

            <div>
              <label htmlFor="sup-file" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Screenshot (optional, PNG/JPG/WebP up to 250KB)
              </label>
              <div className="flex items-center gap-2" data-support-upload>
                <input
                  id="sup-file"
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleFileChange}
                  className="hidden"
                  tabIndex={-1}
                  aria-hidden="true"
                />
                <label
                  htmlFor="sup-file"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      document.getElementById('sup-file')?.click();
                    }
                  }}
                  className="inline-flex items-center justify-center shrink-0 min-h-[44px] min-w-[44px] px-4 rounded-xl border border-[#0F6B70] bg-[#F5EFE6] text-[#0F6B70] text-[14px] font-semibold cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0F6B70]"
                >
                  {attachmentName ? 'Replace screenshot' : 'Choose screenshot'}
                </label>
                <span className="min-w-0 flex-1 truncate text-[13px] text-[#475569]" data-support-filename>
                  {attachmentName ?? 'No file chosen'}
                </span>
                {attachmentName && (
                  <button
                    type="button"
                    onClick={() => {
                      setAttachmentData(null);
                      setAttachmentName(null);
                      const el = document.getElementById('sup-file') as HTMLInputElement | null;
                      if (el) el.value = '';
                    }}
                    className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-2 rounded-xl text-[13px] font-semibold text-[#0F6B70]"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            <div className="rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] px-3 py-2 text-[12px] text-[#475569]">
              Auto-captured context: app <strong>pegpay</strong> · {mode.toUpperCase()} mode · {window.innerWidth}×{window.innerHeight}px
              {piUsername ? ` · @${piUsername}` : ''}
            </div>

            {formError && (
              <p id="support-form-error" role="alert" aria-live="assertive" className="text-[13px] font-medium text-[#DC2626]">
                {formError}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full min-h-[48px] rounded-2xl bg-[#0F6B70] text-white text-[15px] font-semibold disabled:opacity-60"
            >
              {submitting ? 'Sending…' : 'Send support ticket'}
            </button>
          </form>
        </div>

        {/* TAB 2: MY TICKETS */}
        <div
          role="tabpanel"
          id="support-panel-tickets"
          aria-labelledby="support-tab-tickets"
          hidden={tab !== 'tickets'}
          tabIndex={0}
          className="space-y-3"
        >
            {tickets.length === 0 ? (
              <div className="bg-white border border-[#E2E8F0] rounded-2xl p-5 text-center space-y-2">
                <p className="text-[15px] font-semibold text-[#0F172A]">No tickets yet</p>
                <p className="text-[13px] text-[#475569]">Need help with a Pi payment or API key? Submit a ticket and track replies here.</p>
                <button
                  type="button"
                  onClick={() => setTab('new')}
                  className="mt-2 min-h-[44px] px-4 rounded-xl bg-[#0F6B70] text-white text-[14px] font-semibold"
                >
                  Open a ticket
                </button>
              </div>
            ) : (
              tickets.map((t) => {
                const badge = TICKET_STATUS_BADGE[t.status] ?? TICKET_STATUS_BADGE.open;
                const isOpen = expandedId === t.id;
                const msgs = messagesByTicket[t.id] ?? [];
                return (
                  <div key={t.id} className="bg-white border border-[#E2E8F0] rounded-2xl overflow-hidden">
                    <button
                      type="button"
                      onClick={() => void openThread(t.id)}
                      className="w-full min-h-[60px] px-4 py-3 text-left flex items-start justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <p className="text-[14px] font-semibold text-[#0F172A] truncate">{t.subject}</p>
                        <p className="text-[12px] text-[#475569] mt-0.5">
                          {t.id} · {new Date(t.created_at).toLocaleDateString()}
                        </p>
                      </div>
                      <span className={`shrink-0 px-2.5 py-1 rounded-full text-[12px] font-semibold ${badge.cls}`}>
                        {badge.label}
                      </span>
                    </button>
                    {isOpen && (
                      <div className="border-t border-[#E2E8F0] px-4 py-3 space-y-3 bg-[#F8FAFC]">
                        {msgs.map((m) => (
                          <div
                            key={m.id}
                            className={`rounded-xl px-3 py-2 text-[13px] ${
                              m.author_role === 'team'
                                ? 'bg-[#ECFDF5] border border-[#A7F3D0] text-[#065F46]'
                                : 'bg-white border border-[#E2E8F0] text-[#0F172A]'
                            }`}
                          >
                            <p className="text-[12px] font-semibold mb-0.5">
                              {m.author_role === 'team' ? 'PegPay Team' : 'You'}
                            </p>
                            <p className="whitespace-pre-wrap">{m.body}</p>
                          </div>
                        ))}
                        <div className="flex gap-2">
                          <input
                            type="text"
                            value={replyDraft}
                            onChange={(e) => setReplyDraft(e.target.value)}
                            placeholder="Add a reply…"
                            className="flex-1 min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
                          />
                          <button
                            type="button"
                            disabled={replyBusy}
                            onClick={() => void handleSendReply(t.id)}
                            className="min-h-[44px] px-4 rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold"
                          >
                            Reply
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

        {/* TAB 3: FEATURE REQUEST BOARD */}
        <div
          role="tabpanel"
          id="support-panel-feedback"
          aria-labelledby="support-tab-feedback"
          hidden={tab !== 'feedback'}
          tabIndex={0}
          className="space-y-4"
        >
            <form onSubmit={handleCreateFeedback} className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-3">
              <p className="text-[14px] font-semibold text-[#0F172A]">Suggest a feature</p>
              <div>
              <label htmlFor="sup-fb-title" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Short title
              </label>
              <input
                id="sup-fb-title"
                type="text"
                value={fbTitle}
                onChange={(e) => setFbTitle(e.target.value)}
                placeholder="Short title (e.g. Recurring Pi memberships)"
                className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
              />
              </div>
              <div>
              <label htmlFor="sup-fb-desc" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Why would this help?
              </label>
              <textarea
                id="sup-fb-desc"
                rows={2}
                value={fbDesc}
                onChange={(e) => setFbDesc(e.target.value)}
                placeholder="Why would this help your Pi store or app?"
                className="w-full min-h-[64px] px-3 py-2 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
              />
              </div>
              {fbError && <p className="text-[13px] text-[#DC2626]">{fbError}</p>}
              <button
                type="submit"
                disabled={fbBusy}
                className="w-full min-h-[44px] rounded-xl bg-[#0F6B70] text-white text-[14px] font-semibold"
              >
                {fbBusy ? 'Posting…' : 'Post feature request'}
              </button>
            </form>

            <div className="space-y-2.5">
              {posts.length === 0 ? (
                <div className="bg-white border border-[#E2E8F0] rounded-2xl p-4 text-center text-[13px] text-[#475569]">
                  No feature requests yet — be the first to suggest one above!
                </div>
              ) : (
                posts.map((p) => {
                  const badge = FEEDBACK_STATUS_BADGE[p.status] ?? FEEDBACK_STATUS_BADGE.planned;
                  return (
                    <div key={p.id} className="bg-white border border-[#E2E8F0] rounded-2xl p-3.5 flex items-start gap-3">
                      <button
                        type="button"
                        onClick={() => void handleToggleVote(p.id)}
                        aria-label={`Upvote ${p.title}`}
                        className={`min-w-[48px] min-h-[48px] rounded-xl border flex flex-col items-center justify-center shrink-0 transition ${
                          p.voted
                            ? 'bg-[#0F6B70] border-[#0F6B70] text-white'
                            : 'bg-[#F8FAFC] border-[#CBD5E1] text-[#0F172A]'
                        }`}
                      >
                        <span className="text-[12px] leading-none">▲</span>
                        <span className="text-[13px] font-bold mt-0.5">{p.vote_count}</span>
                      </button>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="text-[14px] font-semibold text-[#0F172A]">{p.title}</p>
                          <span className={`px-2 py-0.5 rounded-full text-[12px] font-semibold ${badge.cls}`}>
                            {badge.label}
                          </span>
                        </div>
                        <p className="text-[13px] text-[#475569] mt-1">{p.description}</p>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

        </main>
        <SiteFooter />
      </div>
    </div>
  );
};
