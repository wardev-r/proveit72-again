/**
 * 72 Marketplace — Cloudflare Worker
 * Model: Stripe Application Fees (manual payouts at scale)
 *
 * Required environment variables (set in Cloudflare dashboard):
 *   STRIPE_SECRET_KEY      — sk_test_... or sk_live_...
 *   STRIPE_WEBHOOK_SECRET  — whsec_... (from Stripe dashboard → Webhooks)
 *   PLATFORM_URL           — https://your-domain.com
 *
 * Optional KV namespace binding (name: KV_72) for creator data storage.
 *
 * Routes:
 *   POST /create-checkout-session   Creator subscription signup
 *   POST /connect-onboard           Stripe Connect Express account creation
 *   GET  /dashboard-link            Stripe Express dashboard link
 *   GET  /creator/:id               Get creator profile (full record needs
 *                                   owner key or X-Creator-Token; otherwise
 *                                   public fields only)
 *   PUT  /creator/:id               Update creator price/status (owner key
 *                                   or X-Creator-Token; routing numbers are
 *                                   owner-key only)
 *   POST /creator/:id/token         Mint/rotate a creator token (owner key)
 *   GET  /creators                  List all creators (owner only)
 *   POST /webhook                   Stripe webhook handler
 *   POST /membership/start          "Keep it" trial signup (Fix 7, no card)
 *   POST /membership/keep-it        Keep it: setup-mode card collection (auth)
 *   POST /membership/cancel         One-tap cancel (auth)
 *   GET  /membership/status         Membership state for the dashboard (auth)
 *   scheduled()                     Daily reminder cron (Fix 7)
 */

const STRIPE_API = 'https://api.stripe.com/v1';
// ⚠ INVIOLABLE: creators keep 72%. This is the brand's defining promise — never
// raise this above 0.28. Any fee/cost comes from the CALLER's total or the
// platform's 28%, never from the creator's 72%. (Owner: close doors before 71%.)
const PLATFORM_FEE_PERCENT = 0.28;   // platform keeps 28%, creators keep 72%
const PRODUCT_NAME = '72 Membership'; // created inline per-mode; no pre-made product id needed
const SUBSCRIPTION_AMOUNT_CENTS = 720; // $7.20/month
const TRIAL_DAYS = 30;
// Fix 7 ("Keep it", Rob 2026-12-14): the trial CANCELS by default at day 30
// unless the member taps Keep it. Nobody is charged for forgetting.
const GRACE_DAYS = 7;            // number/link held after pause
const RELEASE_AFTER_DAYS = 30;   // paused this long -> released (number freed)
const DAY_MS = 86400000;
const PAUSED_CALLER_MESSAGE = 'This line is paused right now. No charge was made.';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Owner-Key, X-Creator-Token',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      let result;
      const path = url.pathname;

      if (path === '/create-checkout-session' && request.method === 'POST') {
        result = await handleCheckout(request, env);
      } else if (path === '/create-call-checkout' && request.method === 'POST') {
        result = await handleCallCheckout(request, env);
      } else if (path === '/create-vip-checkout' && request.method === 'POST') {
        result = await handleVipCheckout(request, env);
      } else if (path.startsWith('/vip/') && request.method === 'GET') {
        result = await handleVipStatus(env, path.slice('/vip/'.length));
      } else if (path === '/membership/start' && request.method === 'POST') {
        result = await handleMembershipStartV2(request, env);
      } else if (path === '/membership/keep-it' && request.method === 'POST') {
        result = await handleMembershipKeepIt(request, env);
      } else if (path === '/membership/cancel' && request.method === 'POST') {
        result = await handleMembershipCancel(request, env);
      } else if (path === '/membership/status' && request.method === 'GET') {
        result = await handleMembershipStatus(request, env, url);
      } else if (path === '/membership-start' && request.method === 'POST') {
        result = await handleMembershipStart(request, env);
      } else if (path === '/membership-confirm' && request.method === 'POST') {
        result = await handleMembershipConfirm(request, env);
      } else if (path === '/provision-number' && request.method === 'POST') {
        result = await handleProvisionNumber(request, env);
      } else if (path.startsWith('/call-info/') && request.method === 'GET') {
        result = await handleCallInfo(request, env, path);
      } else if (path.startsWith('/room/') && path.endsWith('/connected') && request.method === 'POST') {
        result = await handleRoomConnected(request, env, roomFromPath(path));
      } else if (path.startsWith('/room/') && path.endsWith('/void') && request.method === 'POST') {
        result = await handleRoomVoid(request, env, roomFromPath(path));
      } else if (path.startsWith('/room/') && request.method === 'GET') {
        result = await handleRoomStatus(env, roomFromPath(path));
      } else if (path === '/connect-onboard' && request.method === 'POST') {
        result = await handleConnectOnboard(request, env);
      } else if (path === '/dashboard-link' && request.method === 'GET') {
        result = await handleDashboardLink(request, env, url);
      } else if (path === '/creators' && request.method === 'GET') {
        result = await handleListCreators(request, env);
      } else if (path === '/test/setup-jane' && request.method === 'GET') {
        result = await handleTestSetupJane(request, env);
      } else if (path === '/voice' && request.method === 'POST') {
        return await handleVoice(request, env);
      } else if (path === '/voice/verify' && request.method === 'POST') {
        return await handleVoiceVerify(request, env);
      } else if (path === '/voice/status' && request.method === 'POST') {
        return await handleVoiceStatus(request, env);
      } else if (path === '/call/start' && request.method === 'POST') {
        result = await handleCallStart(request, env);
      } else if (path.startsWith('/twiml/')) {
        return await handleTwiml(request, env, path);
      } else if (path === '/call/member-status' && request.method === 'POST') {
        return await handleMemberStatus(request, env);
      } else if (path === '/call/caller-status' && request.method === 'POST') {
        return await handleCallerStatus(request, env);
      } else if (path === '/webhook' && request.method === 'POST') {
        return await handleWebhook(request, env);
      } else if (path.startsWith('/creator/')) {
        result = await handleCreatorRoute(request, env, path);
      } else {
        return new Response('Not Found', { status: 404 });
      }

      return json(result, 200, corsHeaders);
    } catch (err) {
      console.error('Worker error:', err.message);
      // Membership auth/paygate refusals carry a real status (401/403) via
      // HttpError (Fix 2 class; Fix 7's httpError factory now aliases it).
      return json({ error: err.message }, err.status || 500, corsHeaders);
    }
  },

  // Fix 7: daily reminder cron (wrangler [triggers] crons — see report).
  // event.scheduledTime is honored so the harness can drive fake days.
  async scheduled(event, env, ctx) {
    const now = (event && event.scheduledTime) || Date.now();
    await runMembershipCron(env, now);
  },
};

// ─── Stripe helpers ──────────────────────────────────────────────────────────

async function stripe(env, method, path, body = null) {
  const opts = {
    method,
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': '2024-04-10',
    },
  };
  if (body) opts.body = encodeBody(body);
  const res = await fetch(`${STRIPE_API}${path}`, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `Stripe error ${res.status}`);
  return data;
}

function encodeBody(obj, prefix = '') {
  return Object.entries(flatten(obj, prefix))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

function flatten(obj, prefix = '') {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v !== null && v !== undefined) {
      if (typeof v === 'object' && !Array.isArray(v)) {
        Object.assign(out, flatten(v, key));
      } else if (Array.isArray(v)) {
        v.forEach((item, i) => {
          if (typeof item === 'object') Object.assign(out, flatten(item, `${key}[${i}]`));
          else out[`${key}[${i}]`] = item;
        });
      } else {
        out[key] = String(v);
      }
    }
  }
  return out;
}

// Cryptographically-random lowercase-alnum token (room ids, capture tokens).
function randToken(len = 12) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(bytes, b => alphabet[b % 36]).join('');
}

// Error carrying an HTTP status, so auth failures return 401/403 instead of
// collapsing into the generic 500. The top-level catch honors err.status.
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ─── Creator auth (Fix 2) ─────────────────────────────────────────────────────
// Each creator record may carry creatorTokenHash: the SHA-256 hex digest of a
// per-creator token. The plaintext token is shown exactly once (at mint or
// signup issuance) and is never stored. The member dashboard sends it as the
// X-Creator-Token header from localStorage. The owner key (X-Owner-Key)
// remains the platform-level credential and is the only one allowed to touch
// call-routing fields.

const CREATOR_SENSITIVE_FIELDS = ['forwardNumber', 'twilioNumber', 'phoneNumber'];
const CREATOR_PUBLIC_FIELDS = ['userId', 'username', 'displayName', 'pricePerCall', 'isOnline', 'callMode', 'bio'];

// 32 random bytes, hex-encoded. Prefixed so a leaked value is recognizable.
function newCreatorToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return '72ct_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

// Constant-time string compare (lengths of hashes/keys are not secret here).
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Owner auth for the creator-write path. Fails CLOSED: if OWNER_API_KEY is
// unset, no request is owner-authenticated. (requireOwnerKey below keeps its
// legacy fail-open behavior for its existing caller, GET /creators.)
function isOwnerAuthed(request, env) {
  if (!env.OWNER_API_KEY) return false;
  const provided = request.headers.get('X-Owner-Key');
  return !!provided && timingSafeEqual(provided, env.OWNER_API_KEY);
}

// Mint a fresh token for a creator record: returns { token, record } where
// record carries only the hash. Rotating simply overwrites the hash, which
// invalidates any previously issued token.
async function mintCreatorTokenRecord(creator) {
  const token = newCreatorToken();
  const record = {
    ...creator,
    creatorTokenHash: await sha256Hex(token),
    creatorTokenIssuedAt: Date.now(),
    updatedAt: Date.now(),
  };
  return { token, record };
}

// Composition seam (Fix 2 issuance x Fix 7 lifecycle): mint-if-missing for
// flows that have already verified the member (a Stripe session or live
// subscription check). Persists and returns the plaintext exactly once;
// an existing token is never rotated or re-shown here.
async function issueCreatorTokenIfMissing(env, record) {
  if (record.creatorTokenHash) return { record };
  const { token, record: minted } = await mintCreatorTokenRecord(record);
  await putCreator(env, record.userId, minted);
  return { record: minted, creatorToken: token };
}

async function isCreatorTokenAuthed(request, creator) {
  const provided = request.headers.get('X-Creator-Token');
  if (!provided || !creator || !creator.creatorTokenHash) return false;
  return timingSafeEqual(await sha256Hex(provided), creator.creatorTokenHash);
}

// Full record as returned to an authenticated owner/creator: everything
// except the token hash, which never leaves the server.
function creatorFullView(creator) {
  const { creatorTokenHash, ...rest } = creator;
  return rest;
}

// Public profile: only fields a caller-facing page needs. Never routing
// numbers, phone, email, or any Stripe identifier.
function creatorPublicView(creator) {
  const view = {};
  for (const key of CREATOR_PUBLIC_FIELDS) {
    if (creator[key] !== undefined) view[key] = creator[key];
  }
  return view;
}

// ─── Route handlers ───────────────────────────────────────────────────────────

async function handleCheckout(request, env) {
  // Fix 7: the old subscription Checkout took a card up front and
  // auto-converted at trial end. It now delegates to the no-card
  // /membership/start flow (cancel_at_period_end from day one) and returns
  // the dashboard URL. Kept as a route so older landing pages keep working.
  const body = await request.json().catch(() => ({}));
  const started = await startMembership(env, {
    email: body.email,
    creatorId: body.creatorId || body.userId,
    username: body.username || body.handle,
    name: body.name,
  });
  return { url: started.dashboardUrl, sessionId: null, userId: started.userId, membershipStatus: started.membershipStatus };
}

// Fix 5 (2026-12-16): the legacy POST /create-call-payment route and its
// handleCallPayment handler were deleted. The route trusted any
// creatorStripeAccountId in the request body and created a PaymentIntent with
// no onboarding or creator-exists check. No page in src/*.html calls it —
// the live paid-call flow is /create-call-checkout (call-first.html). The
// route now falls through to 404.

// Resolve a creator by public handle: try it as a userId first, then match username.
async function resolveCreatorByHandle(env, handle) {
  const direct = await getCreator(env, handle);
  if (direct) return direct;
  if (!env.KV_72) return null;
  const list = await env.KV_72.list({ prefix: 'creator:' });
  for (const k of list.keys) {
    const raw = await env.KV_72.get(k.name);
    if (!raw) continue;
    const c = JSON.parse(raw);
    if (c.username === handle) return c;
  }
  return null;
}

// Public: the /call/<handle> page reads this to show name + price before paying.
async function handleCallInfo(request, env, path) {
  const handle = path.split('/').filter(Boolean)[1];
  if (!handle) throw new Error('handle required');
  const c = await resolveCreatorByHandle(env, handle);
  if (!c) throw new Error('Creator not found');
  return {
    handle: c.username || c.userId,
    name: c.displayName || c.username || 'a 72 creator',
    pricePerCall: Math.max(5, Number(c.pricePerCall) || 5),
    isOnline: c.isOnline !== false,
    // Fix 3: fail closed — a missing chargesEnabled is not ready (matches checkout).
    ready: !!(c.stripeAccountId && c.chargesEnabled === true),
    // Delivery mode: 'frontdesk' = we call the caller (needs their number); else the
    // proven 'code' dial-in. Default is always the safe 'code' path.
    callMode: c.callMode === 'frontdesk' ? 'frontdesk' : 'code',
  };
}

// Caller pays via hosted Checkout, then is redirected into a fresh private room.
// Destination charge: creator keeps 72% (amount − 28% application fee). Inviolable.
async function handleCallCheckout(request, env) {
  const { handle, mode, memberId, channel, callerNumber } = await request.json();
  if (!handle) throw new Error('handle is required');
  let creator = await resolveCreatorByHandle(env, handle);
  if (!creator) throw new Error('Creator not found');
  // Fix 7 paygate: a paused/released member's line refuses BEFORE any
  // Checkout Session exists, so no caller card is ever authorized.
  if (isMembershipPaused(creator)) throw httpError(403, PAUSED_CALLER_MESSAGE);
  if (creator.isOnline === false) throw new Error('This creator is not taking calls right now');

  // Delivery mode is the member's choice. 'frontdesk' = we ring the caller AND the member,
  // park the caller in a lobby, the member screens & accepts (press 1), we bridge & capture.
  // Anything else = the proven 'code' dial-in. Front desk needs the caller's number.
  const callMode = creator.callMode === 'frontdesk' ? 'frontdesk' : 'code';
  const callerNum = typeof callerNumber === 'string' ? callerNumber.replace(/[^\d+]/g, '') : '';
  if (callMode === 'frontdesk' && callerNum.length < 10) {
    throw new Error('A phone number is required so we can call you.');
  }
  // Direct-charge path: a member flagged allowDirectCharge (with no Connect account)
  // takes a paid call WITHOUT Stripe Connect — the charge lands in the platform's own
  // Stripe. Used to prove the phone flow without onboarding. Real creators use Connect.
  // Fix 3 (2026-12-16): fail closed. (a) The direct-charge path is test-mode only —
  // a live KV flag must never route production money into the platform account. It
  // requires a Stripe test key (sk_test_…) or the operator-set ALLOW_DIRECT_CHARGE
  // secret; with live keys the flag is ignored. (b) A Connect creator must have
  // chargesEnabled === true; a missing field (webhook never arrived) is NOT enabled.
  const directChargeAllowed =
    (typeof env.STRIPE_SECRET_KEY === 'string' && env.STRIPE_SECRET_KEY.startsWith('sk_test_')) ||
    env.ALLOW_DIRECT_CHARGE === 'true';
  const directCharge = directChargeAllowed && creator.allowDirectCharge === true && !creator.stripeAccountId;
  if (!directCharge && (!creator.stripeAccountId || creator.chargesEnabled !== true)) {
    throw new Error('This creator has not finished payout setup yet');
  }

  // The 17.2%-covered "join" rate is only for actual members. No membership → no
  // discount. We verify the caller's own member record has a live subscription;
  // spoofing mode:'join' without one is rejected here, not just hidden in the UI.
  if (mode === 'join') {
    const member = memberId ? await getCreator(env, memberId) : null;
    const active = member && ['active_trial', 'active', 'trialing'].includes(member.subscriptionStatus);
    if (!active) throw new Error('The member rate requires a 72 membership — join first.');
    // Acquisition deal only: the 17.2%-covered call is a one-time new-member welcome,
    // not a standing discount. Once used, they pay standard rates like everyone else.
    if (member.acquisitionCallUsed) throw new Error('The new-member rate is a one-time welcome — already used.');
  }

  const handleSlug = (creator.username || creator.userId).toString().replace(/[^a-zA-Z0-9]/g, '');
  const room = `velvetrope-${handleSlug}-${randToken(10)}`; // one-time, hard to guess
  const token = randToken(24);                              // gates connect/void on this room
  const platformUrl = env.PLATFORM_URL || 'https://velvetrope2you.com';
  const name = creator.displayName || creator.username || 'a 72 creator';

  // Amount by mode. 'first-call' = the fixed $10 Emergence first call. 'join' covers
  // 17.2% for a caller who becomes a member (→ $8.28). Any other/absent mode falls back
  // to the creator's standard per-call rate (the simple pay-and-connect flow). The
  // member's 72% of the STATED $10 ($7.20) is inviolable in both first-call modes — the
  // join discount comes out of the platform's cut, never the creator's.
  const STATED_FIRST_CALL_CENTS = 1000;
  const MEMBER_FIRST_CALL_CENTS = Math.round(STATED_FIRST_CALL_CENTS * (1 - PLATFORM_FEE_PERCENT)); // 720
  let amountCents, feeCents, label;
  if (mode === 'first-call') {
    amountCents = STATED_FIRST_CALL_CENTS;                     // $10.00
    feeCents = amountCents - MEMBER_FIRST_CALL_CENTS;          // $2.80 platform · $7.20 member
    label = `72 first call with ${name}`;
  } else if (mode === 'join') {
    amountCents = Math.round(STATED_FIRST_CALL_CENTS * (1 - 0.172)); // $8.28 (17.2% covered)
    feeCents = amountCents - MEMBER_FIRST_CALL_CENTS;          // $1.08 platform · $7.20 member
    label = `72 first call with ${name} · member rate`;
  } else {
    const amt = Math.max(5, Number(creator.pricePerCall) || 5);
    amountCents = Math.round(amt * 100);
    feeCents = Math.round(amountCents * PLATFORM_FEE_PERCENT); // standard 28%
    label = `72 call with ${name}`;
  }

  // Phone delivery: the caller gets a 6-digit code + the member's 772 number. They
  // call it, punch the code, and the member's phone rings. Card captures only when
  // the call actually connects (Twilio dial status), voids otherwise.
  const pin = String(Math.floor(100000 + Math.random() * 900000));
  const dialNumber = creator.twilioNumber || env.PLATFORM_CALL_NUMBER || '';

  // Never authorize a card for a call we cannot connect. The 'code' path needs a
  // number for the caller to dial; without one connect.html has nothing to show
  // and the caller is left holding a PIN with no way to use it. Front desk calls
  // the caller instead, and video goes to the browser room, so neither needs this.
  if (channel !== 'video' && callMode !== 'frontdesk' && !dialNumber) {
    throw new Error(
      `${name} has not finished phone setup yet — no number to call. ` +
      `Nothing was charged.`
    );
  }

  // Base product = phone call (connect.html: call the 772 number + code). Video is the
  // upsell (channel='video' → the browser room). Both share the same money/capture engine.
  // Success routing by delivery mode: video room (upsell) → room.html; front-desk →
  // frontdesk.html (we call you); default phone → connect.html (code dial-in).
  const successUrl = channel === 'video'
    ? `${platformUrl}/room.html?r=${encodeURIComponent(room)}&role=caller&t=${token}`
    : callMode === 'frontdesk'
      ? `${platformUrl}/frontdesk.html?r=${encodeURIComponent(room)}&t=${token}`
      : `${platformUrl}/connect.html?pin=${pin}&num=${encodeURIComponent(dialNumber)}&r=${encodeURIComponent(room)}&t=${token}`;

  const session = await stripe(env, 'POST', '/checkout/sessions', {
    mode: 'payment',
    payment_method_types: ['card'],
    line_items: [{
      price_data: {
        currency: 'usd',
        product_data: { name: label },
        unit_amount: amountCents,
      },
      quantity: 1,
    }],
    payment_intent_data: {
      // AUTHORIZE only — the card is held, not charged. Capture happens the moment
      // the call actually connects (Twilio dial status). No connect = voided.
      capture_method: 'manual',
      // Connect split (creator keeps 72%). Omitted on the direct-charge test path,
      // where the whole amount lands in the platform's own Stripe.
      ...(directCharge ? {} : {
        application_fee_amount: feeCents,
        transfer_data: { destination: creator.stripeAccountId },
      }),
      description: label,
      metadata: {
        creator_id: creator.userId,
        creator_account: creator.stripeAccountId || 'direct',
        room,
        platform_fee_cents: directCharge ? 0 : feeCents,
        creator_earnings_cents: directCharge ? amountCents : amountCents - feeCents,
      },
    },
    success_url: successUrl,
    cancel_url: `${platformUrl}/call/${encodeURIComponent(handle)}`,
    metadata: { creator_id: creator.userId, room, token, kind: 'call' },
  });

  // Track the call session so the phone gate can capture-on-connect or void-on-no-show.
  await putSession(env, room, {
    room, token,
    creatorId: creator.userId,
    creatorAccount: creator.stripeAccountId,
    name, amountCents, feeCents,
    pin,
    creatorTwilioNumber: dialNumber || null,
    forwardNumber: creator.forwardNumber || null,
    used: false,
    callMode,
    callerNumber: callMode === 'frontdesk' ? callerNum : null,
    mode: mode || 'standard',
    memberId: memberId || null,
    status: 'pending',       // pending → authorized → connected → completed | voided
    paymentIntentId: null,
    createdAt: Date.now(),
  });

  // Code → room pointer so the phone leg can find the paid session. Auto-expires (1h).
  if (env.KV_72) {
    await env.KV_72.put(`callpass:${pin}`, JSON.stringify({ room }), { expirationTtl: 3600 });
  }

  return { url: session.url, room, pin };
}

// ─── VIP drop checkout (172collect promos) ───────────────────────────────────
// A fan pays a flat price for a GUARANTEED digital good — code-gated VIP access —
// with any live-call/prize element riding on top as surprise-and-delight. Because
// real value is delivered on payment, capture is automatic (unlike a call, where the
// hold voids if nobody connects).
//
// SAFETY: this route refuses to charge for a promo that isn't explicitly configured
// in KV (`promo:<id>`). A missing/inactive promo returns a clear error instead of
// improvising a charge — a creator's name and a charity's name must never be attached
// to money by default. Configure a promo deliberately; there is no implicit fallback.
async function handleVipCheckout(request, env) {
  const { promo } = await request.json();
  if (!promo) throw new Error('promo is required');

  const cfg = await getPromo(env, promo);
  if (!cfg) throw new Error(`Promo "${promo}" is not configured — nothing is on sale.`);
  if (cfg.active !== true) throw new Error(`Promo "${promo}" is not open right now.`);

  const creator = await getCreator(env, cfg.creatorId);
  if (!creator) throw new Error('Promo creator not found');
  // Fix 3: fail closed — same rule as call checkout; missing chargesEnabled refuses.
  if (!creator.stripeAccountId || creator.chargesEnabled !== true) {
    throw new Error('This creator has not finished payout setup yet');
  }

  // Split. The creator's 72% is inviolable, exactly as on calls. The remaining 28%
  // is what the platform collects as the application fee — and on a cause drop it is
  // split again downstream: the fund's share is recorded here so every cent is
  // auditable, and the platform keeps only the remainder.
  const amountCents = Math.round(Number(cfg.amountCents) || 0);
  if (amountCents < 100) throw new Error('Promo amount is not set');
  const creatorCents  = Math.round(amountCents * (1 - PLATFORM_FEE_PERCENT)); // 72%
  const applicationFee = amountCents - creatorCents;                          // 28%
  const fundPct = Math.min(Math.max(Number(cfg.fundPct) || 0, 0), PLATFORM_FEE_PERCENT);
  const fundCents = Math.round(amountCents * fundPct);        // e.g. 17.2% → the fund
  const platformCents = applicationFee - fundCents;           // what 72 actually keeps
  if (platformCents < 0) throw new Error('Promo split is invalid — fund share exceeds the platform cut');

  const code = 'HOG-' + randToken(4).toUpperCase();
  const platformUrl = env.PLATFORM_URL || 'https://velvetrope2you.com';
  const home = cfg.returnUrl || `${platformUrl}/`;
  const label = cfg.label || `${creator.displayName || 'VIP'} — VIP access`;

  const session = await stripe(env, 'POST', '/checkout/sessions', {
    mode: 'payment',
    payment_method_types: ['card'],
    line_items: [{
      price_data: { currency: 'usd', product_data: { name: label }, unit_amount: amountCents },
      quantity: 1,
    }],
    payment_intent_data: {
      // Guaranteed digital good — delivered on payment, so we capture immediately.
      application_fee_amount: applicationFee,
      transfer_data: { destination: creator.stripeAccountId },
      description: label,
      metadata: {
        promo, code,
        creator_id: creator.userId,
        creator_earnings_cents: creatorCents,
        fund_cents: fundCents,
        fund_name: cfg.fundName || '',
        platform_fee_cents: platformCents,
      },
    },
    success_url: `${home}?code=${encodeURIComponent(code)}`,
    cancel_url: home,
    metadata: { kind: 'vip', promo, code, creator_id: creator.userId },
  });

  // Pending until Stripe confirms payment — the code only unlocks once it's paid.
  if (env.KV_72) {
    await env.KV_72.put(`vip:${code}`, JSON.stringify({
      code, promo, creatorId: creator.userId,
      amountCents, creatorCents, fundCents, platformCents,
      fundName: cfg.fundName || null,
      status: 'pending', createdAt: Date.now(),
    }));
  }

  return { url: session.url, code };
}

// Does this VIP code unlock the room? Only once Stripe says it's paid.
async function handleVipStatus(env, code) {
  if (!code) throw new Error('code is required');
  if (!env.KV_72) return { valid: false };
  const raw = await env.KV_72.get(`vip:${decodeURIComponent(code)}`);
  if (!raw) return { valid: false };
  const v = JSON.parse(raw);
  return { valid: v.status === 'paid', status: v.status, promo: v.promo, drawNumber: v.drawNumber || null };
}

async function getPromo(env, id) {
  if (!env.KV_72) return null;
  const raw = await env.KV_72.get(`promo:${id}`);
  return raw ? JSON.parse(raw) : null;
}

// ─── Join-and-call: new-member acquisition signup (free month) ────────────────
// A caller becoming a member to unlock the one-time 17.2%-covered call.
// Fix 7: this legacy route no longer opens a card-up-front subscription
// Checkout. It starts the same cancel-by-default trial as /membership/start
// and sends the caller straight back to the call page (joined + s=membership),
// where membership-confirm verifies the trial subscription. No card is taken.
async function handleMembershipStart(request, env) {
  const { email, handle } = await request.json();
  if (!email) throw new Error('email is required');
  const platformUrl = env.PLATFORM_URL || 'https://velvetrope2you.com';
  const backTo = handle ? `/call/${encodeURIComponent(handle)}` : '/';
  const started = await startMembership(env, { email });
  return {
    url: `${platformUrl}${backTo}?joined=${started.userId}&s=membership`,
    userId: started.userId,
    ...(started.creatorToken ? { creatorToken: started.creatorToken } : {}),
  };
}

// Confirm the membership synchronously on return (no webhook race), so the caller
// can immediately take their discounted call.
// Fix 7: two shapes — (a) s=membership (new no-card flow): verify the trial
// subscription on the record; (b) a real Checkout session id (in-flight legacy
// Buy Button / Checkout sessions): verify that session as before, write the
// Fix 7 membership fields, and bring a still-trialing legacy subscription
// under the cancel-by-default rule. Path (b) is deprecated once no in-flight
// sessions remain.
async function handleMembershipConfirm(request, env) {
  const { userId, sessionId } = await request.json();
  if (!userId || !sessionId) throw new Error('userId and sessionId are required');
  const member = await getCreator(env, userId);
  if (!member) throw new Error('member not found');

  if (sessionId === 'membership') {
    const subId = member.stripeSubscriptionId || member.subscriptionId;
    if (!subId) throw new Error('membership not active yet');
    const sub = await stripe(env, 'GET', `/subscriptions/${subId}`);
    if (!['trialing', 'active'].includes(sub.status)) throw new Error('membership not active yet');
    const synced = await syncMembershipFromSubscription(env, member, sub, { enforceCancelDefault: true });
    const issued = await issueCreatorTokenIfMissing(env, synced);
    return { ok: true, memberId: userId, ...(issued.creatorToken ? { creatorToken: issued.creatorToken } : {}) };
  }

  const cs = await stripe(env, 'GET', `/checkout/sessions/${sessionId}`);
  let active = false;
  let sub = null;
  if (cs.subscription) {
    sub = await stripe(env, 'GET', `/subscriptions/${cs.subscription}`);
    active = ['trialing', 'active'].includes(sub.status);
  }
  if (!active) throw new Error('membership not active yet');

  const withIds = {
    ...member,
    stripeCustomerId: cs.customer || member.stripeCustomerId,
    stripeSubscriptionId: cs.subscription,
    subscriptionId: cs.subscription,
    subscriptionStarted: member.subscriptionStarted || Date.now(),
  };
  const synced = await syncMembershipFromSubscription(env, withIds, sub, { enforceCancelDefault: true });
  const issued = await issueCreatorTokenIfMissing(env, synced);
  return { ok: true, memberId: userId, ...(issued.creatorToken ? { creatorToken: issued.creatorToken } : {}) };
}


// ─── Fix 7: "Keep it" membership lifecycle ────────────────────────────────────
// State machine on the creator record (pack §5.1/§6):
//   trial --Keep it + first invoice paid--> active
//   trial --day 30, no Keep it--> paused --7d grace--> (held) --30d--> released
//   paused/released --Keep it (new subscription)--> active
//   active --cancel--> (access to period end) --> paused
//   active --payment failure--> notice now, paused at period end
// Extra fields beyond the §6 table: currentPeriodEnd,
// membershipCancelAtPeriodEnd, memberCancelRequested, remindersSuppressed,
// keepItRequestedAt, paymentFailedAt, pendingPauseAt, paymentFailureCancel,
// releasedAt, numberReleasePending, lastNotice {template, at, text, channel}.

// One error helper: Fix 7's httpError(status, message) call sites alias
// Fix 2's HttpError class (same .status contract the top-level catch honors).
const httpError = (status, message) => new HttpError(status, message);

function isoOf(ts) { return new Date(ts).toISOString(); }
function fmtDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
function dashboardUrlFor(env, userId) {
  const platformUrl = env.PLATFORM_URL || 'https://velvetrope2you.com';
  return `${platformUrl}/72-app-dashboard.html?userId=${encodeURIComponent(userId)}`;
}
function isMembershipPaused(creator) {
  return creator && (creator.membershipStatus === 'paused' || creator.membershipStatus === 'released');
}

// Owner/token auth helpers (isOwnerAuthed, sha256Hex, timingSafeEqual,
// isCreatorTokenAuthed, mintCreatorTokenRecord) are Fix 2's, defined above —
// Fix 7's duplicate copies were collapsed into them at composition. Note
// Fix 2's isOwnerAuthed compares the owner key constant-time (Fix 7's copy
// used ===); fail-closed on unset secret is identical.

// Auth for /membership/* (pack §5.2): owner key OR per-creator token,
// verified through Fix 2's helpers (isOwnerAuthed / isCreatorTokenAuthed —
// SHA-256 hex vs creatorTokenHash, constant-time). Token issuance is wired
// into startMembership's new-record path and the verified confirm paths;
// owner auto-mint on /creator/:id touch covers pre-existing members.
async function authorizeMembership(request, env, creatorId) {
  if (!creatorId) throw httpError(400, 'creatorId is required');
  const creator = await getCreator(env, creatorId);
  if (isOwnerAuthed(request, env)) {
    if (!creator) throw httpError(404, 'Creator not found');
    return creator;
  }
  const token = request.headers.get('X-Creator-Token');
  if (!token) throw httpError(401, 'Unauthorized');
  if (!creator) throw httpError(401, 'Unauthorized');
  if (!creator.creatorTokenHash) {
    throw httpError(401, 'Creator token not issued yet — owner mint required');
  }
  if (!(await isCreatorTokenAuthed(request, creator))) throw httpError(401, 'Unauthorized');
  return creator;
}

function membershipIdFrom(body, url) {
  return (body && (body.creatorId || body.userId)) || (url && (url.searchParams.get('creatorId') || url.searchParams.get('userId'))) || null;
}

async function findCreatorByEmail(env, email) {
  if (!env.KV_72 || !email) return null;
  const list = await env.KV_72.list({ prefix: 'creator:' });
  for (const k of list.keys) {
    const raw = await env.KV_72.get(k.name);
    if (!raw) continue;
    const c = JSON.parse(raw);
    if (c.email && c.email.toLowerCase() === String(email).toLowerCase()) return c;
  }
  return null;
}

// Resolve the creator a Stripe object (subscription/invoice/session) belongs
// to: metadata first, then stored customer/subscription ids.
async function resolveCreatorForStripeObject(env, obj) {
  if (!env.KV_72 || !obj) return null;
  const metaId = obj.metadata?.creator_id;
  if (metaId) {
    const byMeta = await getCreator(env, metaId);
    if (byMeta) return byMeta;
  }
  const customerId = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
  const subId = obj.object === 'subscription' ? obj.id : (typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id);
  const list = await env.KV_72.list({ prefix: 'creator:' });
  for (const k of list.keys) {
    const raw = await env.KV_72.get(k.name);
    if (!raw) continue;
    const c = JSON.parse(raw);
    if (subId && (c.stripeSubscriptionId === subId || c.subscriptionId === subId)) return c;
    if (customerId && c.stripeCustomerId === customerId) return c;
  }
  return null;
}

// Create the trial subscription: 30 days, cancel_at_period_end from day one,
// no payment method required. trial_settings cancels if a card is somehow
// still missing at trial end (belt under the cancel-by-default rule).
async function createTrialSubscription(env, creator) {
  const sub = await stripe(env, 'POST', '/subscriptions', {
    customer: creator.stripeCustomerId,
    items: [{
      price_data: {
        currency: 'usd',
        product_data: { name: PRODUCT_NAME },
        recurring: { interval: 'month' },
        unit_amount: SUBSCRIPTION_AMOUNT_CENTS,
      },
    }],
    trial_period_days: TRIAL_DAYS,
    cancel_at_period_end: true,
    payment_behavior: 'default_incomplete',
    trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
    metadata: { creator_id: creator.userId },
  });
  return sub;
}

// New paid subscription for grace reactivation: $7.20 charges immediately on
// the confirmed default payment method. Same record/number/link/rate.
async function createPaidSubscription(env, creator) {
  const sub = await stripe(env, 'POST', '/subscriptions', {
    customer: creator.stripeCustomerId,
    items: [{
      price_data: {
        currency: 'usd',
        product_data: { name: PRODUCT_NAME },
        recurring: { interval: 'month' },
        unit_amount: SUBSCRIPTION_AMOUNT_CENTS,
      },
    }],
    payment_behavior: 'default_incomplete',
    metadata: { creator_id: creator.userId },
  });
  return sub;
}

// Fold a Stripe subscription object into the creator record's Fix 7 fields.
// Legacy mirrors (subscriptionStatus/subscriptionId) are kept in step so the
// join-rate check and number provisioning keep working unchanged.
async function syncMembershipFromSubscription(env, creator, sub, opts = {}) {
  const updated = { ...creator, updatedAt: Date.now() };
  updated.stripeSubscriptionId = sub.id;
  updated.subscriptionId = sub.id;
  if (typeof sub.customer === 'string') updated.stripeCustomerId = sub.customer;
  updated.membershipCancelAtPeriodEnd = sub.cancel_at_period_end === true;
  if (sub.trial_end) updated.trialEndsAt = isoOf(sub.trial_end * 1000);
  if (sub.current_period_end) updated.currentPeriodEnd = isoOf(sub.current_period_end * 1000);

  if (sub.status === 'trialing') {
    updated.membershipStatus = 'trial';
    updated.subscriptionStatus = 'active_trial';
    if (opts.enforceCancelDefault && !updated.keepItAt && sub.cancel_at_period_end !== true) {
      await stripe(env, 'POST', `/subscriptions/${sub.id}`, { cancel_at_period_end: true });
      updated.membershipCancelAtPeriodEnd = true;
    }
  } else if (sub.status === 'active') {
    // Stay 'trial' until the first invoice pays only while still in trial;
    // an active subscription here means money is flowing.
    updated.membershipStatus = updated.membershipStatus === 'trial' && sub.trial_end && sub.trial_end * 1000 > Date.now()
      ? 'trial' : 'active';
    updated.subscriptionStatus = updated.membershipStatus === 'trial' ? 'active_trial' : 'active';
  } else if (sub.status === 'past_due' || sub.status === 'unpaid') {
    if (!updated.paymentFailedAt) updated.paymentFailedAt = isoOf(Date.now());
    if (!updated.pendingPauseAt && updated.currentPeriodEnd) updated.pendingPauseAt = updated.currentPeriodEnd;
  } else if (sub.status === 'canceled') {
    updated.subscriptionStatus = 'cancelled';
    if (updated.membershipStatus !== 'released') {
      updated.membershipStatus = 'paused';
      updated.pausedAt = updated.pausedAt || isoOf(Date.now());
      updated.graceEndsAt = updated.graceEndsAt || isoOf(Date.now() + GRACE_DAYS * DAY_MS);
    }
  }
  await putCreator(env, creator.userId, updated);
  return updated;
}

// Legacy backfill (pack §6): a pre-Fix-7 creator has Buy Button subscription
// fields but no membershipStatus. Derive from Stripe on first status read
// (no bulk rewrite). Falls back to local fields if Stripe is unreachable.
async function deriveMembershipIfLegacy(env, creator) {
  if (!creator || creator.membershipStatus) return creator;
  const subId = creator.stripeSubscriptionId || creator.subscriptionId;
  if (subId) {
    try {
      const sub = await stripe(env, 'GET', `/subscriptions/${subId}`);
      return await syncMembershipFromSubscription(env, creator, sub, { enforceCancelDefault: true });
    } catch (_) { /* fall through to local derivation */ }
  }
  const updated = { ...creator, updatedAt: Date.now() };
  if (['active_trial', 'trialing'].includes(creator.subscriptionStatus)) {
    updated.membershipStatus = 'trial';
    updated.trialEndsAt = creator.trialEndsAt || isoOf((creator.subscriptionStarted || creator.createdAt || Date.now()) + TRIAL_DAYS * DAY_MS);
    updated.membershipCancelAtPeriodEnd = true;
  } else if (creator.subscriptionStatus === 'active') {
    updated.membershipStatus = 'active';
  } else if (creator.subscriptionStatus === 'cancelled') {
    updated.membershipStatus = 'paused';
    updated.pausedAt = isoOf(Date.now());
    updated.graceEndsAt = isoOf(Date.now() + GRACE_DAYS * DAY_MS);
  } else {
    return creator; // no membership signals at all — leave untouched
  }
  if (subId) updated.stripeSubscriptionId = subId;
  await putCreator(env, creator.userId, updated);
  return updated;
}

// The paused transition, shared by subscription.deleted and the cron belt.
async function pauseMembership(env, creator, { template = 'paused' } = {}) {
  const now = Date.now();
  const updated = {
    ...creator,
    membershipStatus: 'paused',
    subscriptionStatus: 'cancelled',
    pausedAt: isoOf(now),
    graceEndsAt: isoOf(now + GRACE_DAYS * DAY_MS),
    isOnline: false,
    paymentFailedAt: null,
    pendingPauseAt: null,
    paymentFailureCancel: false,
    updatedAt: now,
  };
  await sendMemberNotice(env, updated, template, { graceDate: fmtDate(updated.graceEndsAt) });
  return updated;
}

// ── Member notices (pack §5.4/§5.5) ──────────────────────────────────────────
// One seam: sendMemberNotice(creator, template, vars). SMS goes out via the
// existing Twilio REST wiring when the member has a phone number and Twilio
// creds are configured; otherwise the notice is log-only. Email is Rob's open
// provider decision — add it inside this function when chosen; call sites do
// not change. Every notice is recorded as creator.lastNotice for audit.
const NOTICE_TEMPLATES = {
  // Pack §5.5 verbatim templates ([date]/[link] filled):
  'trial-25': (v) => `Your free 72 month ends ${v.date}. Tap Keep it to stay live at $7.20/mo — or do nothing and it stops, $0 charged. ${v.link}`,
  'trial-27': (v) => `Your free 72 month ends ${v.date}. Tap Keep it to stay live at $7.20/mo — or do nothing and it stops, $0 charged. ${v.link}`,
  'trial-29': (v) => `Tomorrow your 72 trial ends. Keep it ($7.20/mo) or let it stop — either way, no surprise charge. ${v.link}`,
  'trial-ended': (v) => `Your 72 trial ended and $0 was charged. Your number and link are held until ${v.graceDate}. Tap Keep it to go live again. ${v.link}`,
  'grace-3': (v) => `Your 72 number is held until ${v.date}. Keep it to stay live — $7.20/mo, cancel anytime. ${v.link}`,
  'keepit-confirmed': (v) => `You're in. $7.20/mo starts ${v.date}. We'll remind you 3 days before every charge, and cancel is one tap.`,
  'renewal': (v) => `Your $7.20 72 membership renews ${v.date}. Cancel anytime before then in your dashboard — no charge if you do.`,
  'earnings': (v) => `You just earned $${v.amount} on 72. Tap Keep it to stay live after ${v.date} — $7.20/mo, cancel anytime.`,
  // Composed (pack requires the notice; no verbatim string given):
  'paused': (v) => `Your 72 membership has paused and no further charges will be made. Your number and link are held until ${v.graceDate}. Tap Keep it to go live again. ${v.link}`,
  'payment-failed': (v) => `Your $7.20 72 membership payment didn't go through. Update your card in your dashboard before ${v.date} to stay live — if it stays unpaid, your line pauses at period end. ${v.link}`,
};

async function sendMemberNotice(env, creator, template, vars = {}, extraFields = {}) {
  const build = NOTICE_TEMPLATES[template];
  if (!build) throw new Error(`unknown notice template: ${template}`);
  const link = dashboardUrlFor(env, creator.userId);
  const text = build({
    date: fmtDate(creator.trialEndsAt || creator.currentPeriodEnd),
    graceDate: fmtDate(creator.graceEndsAt),
    link,
    ...vars,
  });
  let channel = 'log';
  const to = creator.phoneNumber || creator.forwardNumber;
  const from = creator.twilioNumber || env.PLATFORM_CALL_NUMBER;
  if (to && from && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) {
    try {
      await twilio(env, 'POST', '/Messages.json', { To: to, From: from, Body: text });
      channel = 'sms';
    } catch (err) {
      console.error(`sendMemberNotice SMS failed (${template}):`, err.message);
    }
  }
  console.log(`Member notice [${template}] via ${channel} to ${creator.userId}: ${text}`);
  const updated = {
    ...creator,
    ...extraFields,
    lastNotice: { template, at: isoOf(Date.now()), text, channel },
    updatedAt: Date.now(),
  };
  await putCreator(env, creator.userId, updated);
  return updated;
}

// First-capture earnings prompt (pack §5.4): once, only while trialing.
async function maybeSendEarningsPrompt(env, session) {
  if (!env.KV_72 || !session || !session.creatorId) return;
  const creator = await getCreator(env, session.creatorId);
  if (!creator) return;
  if (creator.membershipStatus !== 'trial' || creator.firstEarningPromptSent) return;
  const earnedCents = Math.max(0, (session.amountCents || 0) - (session.feeCents || 0));
  await sendMemberNotice(env, creator, 'earnings',
    { amount: (earnedCents / 100).toFixed(2), date: fmtDate(creator.trialEndsAt) },
    { firstEarningPromptSent: true });
}

// ── Membership routes ─────────────────────────────────────────────────────────

function membershipStatusPayload(env, creator) {
  const status = creator.membershipStatus || null;
  let nextCharge = null;
  if (status === 'trial' && creator.keepItAt && creator.membershipCancelAtPeriodEnd === false && creator.trialEndsAt) {
    nextCharge = { date: creator.trialEndsAt, amountCents: SUBSCRIPTION_AMOUNT_CENTS, amount: '7.20' };
  } else if (status === 'active' && !creator.membershipCancelAtPeriodEnd && creator.currentPeriodEnd) {
    nextCharge = { date: creator.currentPeriodEnd, amountCents: SUBSCRIPTION_AMOUNT_CENTS, amount: '7.20' };
  }
  const trialDaysLeft = status === 'trial' && creator.trialEndsAt
    ? Math.max(0, Math.ceil((Date.parse(creator.trialEndsAt) - Date.now()) / DAY_MS)) : null;
  const earningsCents = typeof creator.totalEarningsCents === 'number' ? creator.totalEarningsCents : null;
  return {
    ok: true,
    userId: creator.userId,
    membershipStatus: status,
    trialEndsAt: creator.trialEndsAt || null,
    trialDaysLeft,
    graceEndsAt: creator.graceEndsAt || null,
    pausedAt: creator.pausedAt || null,
    keepItAt: creator.keepItAt || null,
    lastPaidAt: creator.lastPaidAt || null,
    cancelAtPeriodEnd: creator.membershipCancelAtPeriodEnd === true,
    currentPeriodEnd: creator.currentPeriodEnd || null,
    nextCharge,
    // Lifetime earnings are derivable from totalEarningsCents (maintained by
    // payment_intent.succeeded); omitted as null when the record predates it.
    lifetimeEarningsCents: earningsCents,
    lifetimeEarnings: earningsCents === null ? null : (earningsCents / 100).toFixed(2),
    twilioNumber: creator.twilioNumber || null,
    dashboardUrl: dashboardUrlFor(env, creator.userId),
  };
}

// Core signup, shared by /membership/start, legacy /membership-start and
// /create-checkout-session. Idempotent per creator: an existing live
// subscription returns its status instead of creating a second one.
async function startMembership(env, { email, creatorId, username, name, rate, phoneNumber } = {}) {
  if (!email && !creatorId) throw httpError(400, 'email is required');
  let creator = creatorId ? await getCreator(env, creatorId) : null;
  if (!creator && email) creator = await findCreatorByEmail(env, email);

  let mintedToken;
  if (creator) {
    creator = await deriveMembershipIfLegacy(env, creator);
    const subId = creator.stripeSubscriptionId || creator.subscriptionId;
    if (subId && ['trial', 'active', 'paused'].includes(creator.membershipStatus)) {
      // Already a member (or paused awaiting Keep it) — no duplicate.
      return { ...membershipStatusPayload(env, creator), existing: true };
    }
  } else {
    const slug = String(username || '').replace(/^@/, '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    let userId = slug && !(await getCreator(env, slug)) ? slug : 'member-' + randToken(12);
    const parsedRate = rate !== undefined && rate !== null ? parseInt(String(rate).replace(/[^0-9]/g, ''), 10) : NaN;
    creator = {
      userId,
      username: slug || userId,
      displayName: name || undefined,
      email,
      phoneNumber: phoneNumber || undefined,
      pricePerCall: Number.isFinite(parsedRate) && parsedRate >= 5 ? parsedRate : undefined,
      role: 'member',
      subscriptionStatus: 'pending',
      acquisitionCallUsed: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    // Fix 2 issuance hooked into the new-record path: mint now (hash only at
    // rest), plaintext rides back in this response — the same channel that
    // carries userId to the signup client. The existing-record path above
    // deliberately does NOT issue: it is an unauthenticated email lookup, so
    // returning a token there would hand it to anyone who knows the email.
    // Existing tokenless members get theirs at verified confirm or owner
    // auto-mint on /creator/:id touch.
    const minted = await mintCreatorTokenRecord(creator);
    creator = minted.record;
    mintedToken = minted.token;
    await putCreator(env, userId, creator);
  }

  if (!creator.stripeCustomerId) {
    const customer = await stripe(env, 'POST', '/customers', {
      email: creator.email || email,
      name: creator.displayName || name || undefined,
      metadata: { creator_id: creator.userId },
    });
    creator = { ...creator, stripeCustomerId: customer.id };
    await putCreator(env, creator.userId, creator);
  }

  const sub = await createTrialSubscription(env, creator);
  const trialEndsAt = sub.trial_end ? isoOf(sub.trial_end * 1000) : isoOf(Date.now() + TRIAL_DAYS * DAY_MS);
  const updated = {
    ...creator,
    membershipStatus: 'trial',
    stripeSubscriptionId: sub.id,
    subscriptionId: sub.id,
    subscriptionStatus: 'active_trial',
    subscriptionStarted: creator.subscriptionStarted || Date.now(),
    trialEndsAt,
    currentPeriodEnd: sub.current_period_end ? isoOf(sub.current_period_end * 1000) : trialEndsAt,
    membershipCancelAtPeriodEnd: true,
    memberCancelRequested: false,
    remindersSuppressed: false,
    keepItAt: null,
    pausedAt: null,
    graceEndsAt: null,
    updatedAt: Date.now(),
  };
  await putCreator(env, creator.userId, updated);
  return { ...membershipStatusPayload(env, updated), existing: false, ...(mintedToken ? { creatorToken: mintedToken } : {}) };
}

async function handleMembershipStartV2(request, env) {
  const body = await request.json().catch(() => ({}));
  return startMembership(env, {
    email: body.email,
    creatorId: body.creatorId || body.userId,
    username: body.username || body.handle,
    name: body.name,
    rate: body.rate ?? body.pricePerCall,
    phoneNumber: body.phoneNumber,
  });
}

async function createKeepItSetupSession(env, creator) {
  const platformUrl = env.PLATFORM_URL || 'https://velvetrope2you.com';
  const session = await stripe(env, 'POST', '/checkout/sessions', {
    mode: 'setup',
    payment_method_types: ['card'],
    customer: creator.stripeCustomerId,
    success_url: `${platformUrl}/72-app-dashboard.html?userId=${encodeURIComponent(creator.userId)}&keepit=done`,
    cancel_url: dashboardUrlFor(env, creator.userId),
    metadata: { creator_id: creator.userId, kind: 'keepit-setup' },
  });
  await putCreator(env, creator.userId, {
    ...creator, keepItRequestedAt: isoOf(Date.now()), updatedAt: Date.now(),
  });
  return session;
}

async function handleMembershipKeepIt(request, env) {
  const body = await request.json().catch(() => ({}));
  let creator = await authorizeMembership(request, env, membershipIdFrom(body));
  creator = await deriveMembershipIfLegacy(env, creator);
  const status = creator.membershipStatus;

  if (status === 'trial') {
    if (creator.keepItAt && creator.membershipCancelAtPeriodEnd === false) {
      return { ...membershipStatusPayload(env, creator), alreadyKept: true };
    }
    const session = await createKeepItSetupSession(env, creator);
    return { ok: true, url: session.url, sessionId: session.id, membershipStatus: status };
  }

  if (status === 'active') {
    if (!creator.membershipCancelAtPeriodEnd) {
      return { ...membershipStatusPayload(env, creator), alreadyKept: true };
    }
    // Undo a pending cancel: an active member already has a card on file.
    const subId = creator.stripeSubscriptionId || creator.subscriptionId;
    await stripe(env, 'POST', `/subscriptions/${subId}`, { cancel_at_period_end: false });
    const updated = {
      ...creator,
      membershipCancelAtPeriodEnd: false,
      memberCancelRequested: false,
      remindersSuppressed: false,
      keepItAt: creator.keepItAt || isoOf(Date.now()),
      updatedAt: Date.now(),
    };
    await sendMemberNotice(env, updated, 'keepit-confirmed', { date: fmtDate(updated.currentPeriodEnd) });
    return { ...membershipStatusPayload(env, updated), alreadyKept: false, resumed: true };
  }

  if (status === 'paused' || status === 'released') {
    // Setup confirmation first; the new subscription is created only when
    // checkout.session.completed (kind=keepit-setup) lands. No charge before
    // the member completes that screen.
    const session = await createKeepItSetupSession(env, creator);
    return { ok: true, url: session.url, sessionId: session.id, membershipStatus: status, reactivation: true };
  }

  throw httpError(400, 'No membership to keep — start one first');
}

// checkout.session.completed with kind=keepit-setup: attach the confirmed
// card as the customer's default, then either un-cancel the trial or create
// the reactivation subscription.
async function onKeepItSetupComplete(session, creator, env) {
  const customerId = session.customer || creator.stripeCustomerId;
  let paymentMethodId = null;
  if (session.setup_intent) {
    const si = await stripe(env, 'GET', `/setup_intents/${session.setup_intent}`);
    paymentMethodId = typeof si.payment_method === 'string' ? si.payment_method : si.payment_method?.id;
  }
  if (paymentMethodId && customerId) {
    await stripe(env, 'POST', `/customers/${customerId}`, {
      invoice_settings: { default_payment_method: paymentMethodId },
    });
  }
  const nowIso = isoOf(Date.now());
  const base = {
    ...creator,
    stripeCustomerId: customerId || creator.stripeCustomerId,
    keepItAt: nowIso,
    memberCancelRequested: false,
    remindersSuppressed: false,
    updatedAt: Date.now(),
  };

  if (creator.membershipStatus === 'trial') {
    const subId = creator.stripeSubscriptionId || creator.subscriptionId;
    await stripe(env, 'POST', `/subscriptions/${subId}`, { cancel_at_period_end: false });
    const updated = { ...base, membershipCancelAtPeriodEnd: false };
    await sendMemberNotice(env, updated, 'keepit-confirmed', { date: fmtDate(updated.trialEndsAt) });
    return;
  }

  // Paused/released: a cancelled Stripe subscription cannot be revived, so
  // create a new one. $7.20 charges immediately; invoice.paid confirms.
  const sub = await createPaidSubscription(env, base);
  const updated = {
    ...base,
    stripeSubscriptionId: sub.id,
    subscriptionId: sub.id,
    membershipStatus: sub.status === 'active' || sub.status === 'trialing' ? 'active' : creator.membershipStatus,
    subscriptionStatus: sub.status === 'active' ? 'active' : creator.subscriptionStatus,
    currentPeriodEnd: sub.current_period_end ? isoOf(sub.current_period_end * 1000) : null,
    membershipCancelAtPeriodEnd: false,
    pausedAt: null,
    graceEndsAt: null,
    lastReminderKey: null,
    isOnline: true,
  };
  await sendMemberNotice(env, updated, 'keepit-confirmed', { date: fmtDate(nowIso) });
}

async function handleMembershipCancel(request, env) {
  const body = await request.json().catch(() => ({}));
  let creator = await authorizeMembership(request, env, membershipIdFrom(body));
  creator = await deriveMembershipIfLegacy(env, creator);
  const status = creator.membershipStatus;

  if (status === 'paused' || status === 'released') {
    return {
      ...membershipStatusPayload(env, creator),
      alreadyPaused: true,
      message: 'Your membership is already paused. $0 will be charged.',
    };
  }
  if (!status) throw httpError(400, 'No membership to cancel');

  const subId = creator.stripeSubscriptionId || creator.subscriptionId;
  if (subId) {
    await stripe(env, 'POST', `/subscriptions/${subId}`, { cancel_at_period_end: true });
  }
  const updated = {
    ...creator,
    membershipCancelAtPeriodEnd: true,
    memberCancelRequested: true,
    remindersSuppressed: true,
    updatedAt: Date.now(),
  };
  await putCreator(env, creator.userId, updated);
  const message = status === 'trial'
    ? `You're set to stop on ${fmtDate(updated.trialEndsAt)}. $0 will be charged.`
    : `You're set to stop on ${fmtDate(updated.currentPeriodEnd)}. No further charges after that.`;
  return { ...membershipStatusPayload(env, updated), message };
}

async function handleMembershipStatus(request, env, url) {
  let creator = await authorizeMembership(request, env, membershipIdFrom(null, url));
  creator = await deriveMembershipIfLegacy(env, creator);
  return membershipStatusPayload(env, creator);
}

// ── Daily cron (pack §5.4) ────────────────────────────────────────────────────
// Day-25 / day-29 trial notices, grace-3-days, renewal-3-days, the
// payment-failure pause belt, and paused->released after 30 days.
// Dedupe: lastReminderKey. Released marks the record; the Twilio number
// itself is freed only with Rob's per-number go (pack §9), so the record
// carries numberReleasePending instead of auto-releasing the number.
async function runMembershipCron(env, now = Date.now()) {
  const summary = { checked: 0, sent: [], paused: [], released: [] };
  if (!env.KV_72) return summary;
  const list = await env.KV_72.list({ prefix: 'creator:' });
  for (const k of list.keys) {
    const raw = await env.KV_72.get(k.name);
    if (!raw) continue;
    let c = JSON.parse(raw);
    if (!c.membershipStatus) continue; // legacy records backfill on status read
    summary.checked++;
    const daysUntil = (iso) => iso ? Math.ceil((Date.parse(iso) - now) / DAY_MS) : null;

    // Payment-failure belt: pause at period end even if a webhook was missed.
    if (c.paymentFailedAt && c.pendingPauseAt && now >= Date.parse(c.pendingPauseAt)
        && c.membershipStatus !== 'paused' && c.membershipStatus !== 'released') {
      const subId = c.stripeSubscriptionId || c.subscriptionId;
      if (subId) {
        try { await stripe(env, 'DELETE', `/subscriptions/${subId}`); } catch (_) {}
      }
      c = await pauseMembership(env, c, { template: 'paused' });
      summary.paused.push(c.userId);
      continue;
    }

    if (c.membershipStatus === 'trial' && c.trialEndsAt && now < Date.parse(c.trialEndsAt)) {
      const d = daysUntil(c.trialEndsAt);
      if (c.keepItAt && c.membershipCancelAtPeriodEnd === false) {
        const key = `renewal-${c.trialEndsAt}`;
        if (d <= 3 && c.lastReminderKey !== key) {
          c = await sendMemberNotice(env, c, 'renewal', { date: fmtDate(c.trialEndsAt) }, { lastReminderKey: key });
          summary.sent.push(`${c.userId}:${key}`);
        }
      } else if (!c.remindersSuppressed) {
        if (d <= 1 && c.lastReminderKey !== 'trial-29') {
          c = await sendMemberNotice(env, c, 'trial-29', {}, { lastReminderKey: 'trial-29' });
          summary.sent.push(`${c.userId}:trial-29`);
        } else if (d <= 5 && c.lastReminderKey !== 'trial-25' && c.lastReminderKey !== 'trial-27' && c.lastReminderKey !== 'trial-29') {
          c = await sendMemberNotice(env, c, 'trial-25', {}, { lastReminderKey: 'trial-25' });
          summary.sent.push(`${c.userId}:trial-25`);
        }
      }
    } else if (c.membershipStatus === 'active' && c.currentPeriodEnd && !c.membershipCancelAtPeriodEnd) {
      const d = daysUntil(c.currentPeriodEnd);
      const key = `renewal-${c.currentPeriodEnd}`;
      if (d !== null && d <= 3 && d >= 0 && c.lastReminderKey !== key) {
        c = await sendMemberNotice(env, c, 'renewal', { date: fmtDate(c.currentPeriodEnd) }, { lastReminderKey: key });
        summary.sent.push(`${c.userId}:${key}`);
      }
    } else if (c.membershipStatus === 'paused') {
      const pausedAtMs = c.pausedAt ? Date.parse(c.pausedAt) : null;
      if (pausedAtMs && now >= pausedAtMs + RELEASE_AFTER_DAYS * DAY_MS) {
        c = {
          ...c,
          membershipStatus: 'released',
          releasedAt: isoOf(now),
          numberReleasePending: !!c.twilioNumber,
          updatedAt: now,
        };
        await putCreator(env, c.userId, c);
        summary.released.push(c.userId);
      } else if (c.graceEndsAt && now < Date.parse(c.graceEndsAt)) {
        const d = daysUntil(c.graceEndsAt);
        const key = `grace-3-${c.graceEndsAt}`;
        if (d <= 3 && c.lastReminderKey !== key) {
          c = await sendMemberNotice(env, c, 'grace-3', { date: fmtDate(c.graceEndsAt) }, { lastReminderKey: key });
          summary.sent.push(`${c.userId}:${key}`);
        }
      }
    }
  }
  return summary;
}

// ─── Twilio number — a member's free number, provisioned ON REQUEST ───────────
// Not automatic: the member claims it from their dashboard when they log back in.
// Idempotent and gated on an active membership. No-ops safely until Twilio creds
// (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN) are configured, so preview won't buy.
async function handleProvisionNumber(request, env) {
  const { memberId } = await request.json();
  if (!memberId) throw new Error('memberId is required');
  const member = await getCreator(env, memberId);
  if (!member) throw new Error('member not found');
  const active = ['active_trial', 'active', 'trialing'].includes(member.subscriptionStatus);
  if (!active) throw new Error('An active membership is required to claim a number.');
  if (member.twilioNumber) return { number: member.twilioNumber, alreadyHad: true };
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) {
    return { number: null, pending: true, reason: 'Number provisioning is not switched on yet.' };
  }
  const number = await buyTwilioNumber(env);
  await putCreator(env, memberId, {
    ...member, twilioNumber: number, numberProvisionedAt: Date.now(), updatedAt: Date.now(),
  });
  return { number };
}

async function twilio(env, method, path, body) {
  const auth = btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`);
  const opts = { method, headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' } };
  if (body) opts.body = new URLSearchParams(body).toString();
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}${path}`, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `Twilio error ${res.status}`);
  return data;
}

async function buyTwilioNumber(env) {
  // Grab one available US local number, buy it, and point its Voice webhook at us.
  // Brand rule (agents.json): numbers must be in the 772 area code ONLY.
  const voiceBase = env.PLATFORM_API || 'https://api.velvetrope2you.com';
  const areaCode = env.TWILIO_AREA_CODE || '772';
  const avail = await twilio(env, 'GET', `/AvailablePhoneNumbers/US/Local.json?AreaCode=${encodeURIComponent(areaCode)}&VoiceEnabled=true&SmsEnabled=true&PageSize=1`);
  const candidate = avail.available_phone_numbers && avail.available_phone_numbers[0] && avail.available_phone_numbers[0].phone_number;
  if (!candidate) throw new Error(`No ${areaCode} numbers available right now — try again shortly.`);
  const bought = await twilio(env, 'POST', '/IncomingPhoneNumbers.json', {
    PhoneNumber: candidate,
    VoiceUrl: `${voiceBase}/voice`,
    VoiceMethod: 'POST',
    FriendlyName: '72 member number',
  });
  return bought.phone_number;
}

async function handleConnectOnboard(request, env) {
  const { email, userId, firstName, lastName } = await request.json();
  if (!email || !userId) throw new Error('email and userId are required');

  const platformUrl = env.PLATFORM_URL || 'https://your-domain.com';

  const account = await stripe(env, 'POST', '/accounts', {
    type: 'express',
    email,
    capabilities: {
      card_payments: { requested: true },
      transfers: { requested: true },
    },
    business_type: 'individual',
    individual: {
      first_name: firstName || '',
      last_name: lastName || '',
      email,
    },
    metadata: { user_id: userId, source: '72-platform' },
  });

  // Issue a creator token with the record if it has none yet. The plaintext
  // is delivered once: in this response and in the onboarding return_url,
  // which lands on the member dashboard (it stores the token and strips it
  // from the address bar). An existing token is never rotated here.
  const existing = env.KV_72 ? await getCreator(env, userId) : null;
  let creatorToken;
  let tokenFields = {};
  if (env.KV_72 && !existing?.creatorTokenHash) {
    creatorToken = newCreatorToken();
    tokenFields = { creatorTokenHash: await sha256Hex(creatorToken), creatorTokenIssuedAt: Date.now() };
  }
  const tokenParam = creatorToken ? `&token=${encodeURIComponent(creatorToken)}` : '';

  const link = await stripe(env, 'POST', '/account_links', {
    account: account.id,
    refresh_url: `${platformUrl}/72-app-dashboard.html?onboard=refresh&userId=${userId}`,
    return_url: `${platformUrl}/72-app-dashboard.html?onboard=complete&userId=${userId}${tokenParam}`,
    type: 'account_onboarding',
  });

  if (env.KV_72) {
    await putCreator(env, userId, {
      ...existing,
      ...tokenFields,
      userId,
      email,
      stripeAccountId: account.id,
      onboardingComplete: false,
      chargesEnabled: false,
      payoutsEnabled: false,
      createdAt: existing?.createdAt || Date.now(),
      updatedAt: Date.now(),
    });
  }

  return { accountId: account.id, onboardingUrl: link.url, ...(creatorToken ? { creatorToken } : {}) };
}

async function handleDashboardLink(request, env, url) {
  const accountId = url.searchParams.get('accountId');
  if (!accountId) throw new Error('accountId query param required');
  const link = await stripe(env, 'POST', `/accounts/${accountId}/login_links`, {});
  return { url: link.url };
}

async function handleListCreators(request, env) {
  requireOwnerKey(request, env);
  if (!env.KV_72) return { creators: [], total: 0 };
  const list = await env.KV_72.list({ prefix: 'creator:' });
  const creators = await Promise.all(
    list.keys.map(async (k) => {
      const raw = await env.KV_72.get(k.name);
      return raw ? JSON.parse(raw) : null;
    })
  );
  return { creators: creators.filter(Boolean).map(creatorFullView), total: creators.length };
}

async function handleCreatorRoute(request, env, path) {
  const segments = path.split('/').filter(Boolean);
  const userId = segments[1];
  if (!userId) throw new HttpError(400, 'userId required');

  // POST /creator/:id/token — owner mints or rotates the creator's dashboard
  // token. The plaintext is returned exactly once; only its SHA-256 hash is
  // stored, so a KV leak does not hand out working tokens.
  if (segments[2] === 'token') {
    if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (!isOwnerAuthed(request, env)) throw new HttpError(401, 'Unauthorized');
    const creator = await getCreator(env, userId);
    if (!creator) throw new HttpError(404, 'Creator not found');
    const { token, record } = await mintCreatorTokenRecord(creator);
    await putCreator(env, userId, record);
    return { ok: true, userId, creatorToken: token };
  }

  if (request.method === 'GET') {
    let creator = await getCreator(env, userId);
    if (!creator) throw new HttpError(404, 'Creator not found');
    const ownerAuthed = isOwnerAuthed(request, env);
    const tokenAuthed = await isCreatorTokenAuthed(request, creator);
    // Authenticated reads sync Connect status from Stripe so a just-finished
    // onboarding shows ready immediately, webhook or no webhook.
    if ((ownerAuthed || tokenAuthed) && creator.stripeAccountId && creator.chargesEnabled !== true) {
      creator = await syncConnectStatus(env, creator);
    }
    if (ownerAuthed) {
      // Auto-mint (Rob's mint-path choice, 2026-12-16): an owner touch on a
      // tokenless record mints its token and returns the plaintext once, so
      // existing members get dashboard links without a separate mint step.
      // Never rotates an existing token; unauthenticated reads never mint.
      if (!creator.creatorTokenHash) {
        const { token, record } = await mintCreatorTokenRecord(creator);
        await putCreator(env, userId, record);
        return { ...creatorFullView(record), creatorToken: token };
      }
      return creatorFullView(creator);
    }
    if (tokenAuthed) return creatorFullView(creator);
    // A presented-but-invalid token is an auth failure, not a downgrade to
    // the public view — the dashboard needs to know its token is bad.
    if (request.headers.get('X-Creator-Token')) throw new HttpError(401, 'Unauthorized');
    return creatorPublicView(creator);
  }

  if (request.method === 'PUT') {
    const existing = await getCreator(env, userId);
    const ownerAuthed = isOwnerAuthed(request, env);
    const tokenAuthed = await isCreatorTokenAuthed(request, existing);
    if (!ownerAuthed && !tokenAuthed) throw new HttpError(401, 'Unauthorized');

    const body = await request.json();
    // Call-routing fields decide where paid calls land; only the owner key
    // may set them. A creator-token request that includes one is refused
    // outright (403) rather than silently dropping the field.
    if (!ownerAuthed && CREATOR_SENSITIVE_FIELDS.some((k) => k in body)) {
      throw new HttpError(403, 'Routing numbers can only be changed with the owner key');
    }
    const allowed = ['pricePerCall', 'isOnline', 'displayName', 'bio', 'phoneNumber', 'username', 'twilioNumber', 'forwardNumber', 'callMode'];
    const updates = {};
    for (const key of allowed) {
      if (key in body) updates[key] = body[key];
    }
    if (updates.pricePerCall !== undefined && updates.pricePerCall < 5) {
      throw new HttpError(400, 'Price must be at least $5');
    }
    // Owner key keeps the legacy upsert behavior; a creator token can only
    // ever match an existing record, so token writes cannot create one.
    const base = existing || { userId };
    let updated = { ...base, ...updates, updatedAt: Date.now() };
    // Auto-mint on owner touch (see GET): owner writes to a tokenless record
    // mint its token and return the plaintext once.
    let mintedToken;
    if (ownerAuthed && !updated.creatorTokenHash) {
      const minted = await mintCreatorTokenRecord(updated);
      updated = minted.record;
      mintedToken = minted.token;
    }
    await putCreator(env, userId, updated);
    return mintedToken
      ? { ...creatorFullView(updated), creatorToken: mintedToken }
      : creatorFullView(updated);
  }

  throw new HttpError(405, 'Method not allowed');
}

// ─── Webhook ──────────────────────────────────────────────────────────────────

async function handleWebhook(request, env) {
  // Fix 4 (2026-12-16): signature verification is unconditional. The raw body is
  // read first (the HMAC covers the exact bytes), and the request is rejected
  // with 400 when the webhook secret is not configured, the signature header is
  // missing, the signature does not verify, or its timestamp is outside the
  // 5-minute tolerance (replay window). Nothing is parsed or processed before
  // verification passes.
  const body = await request.text();
  const sig = request.headers.get('stripe-signature');

  if (!env.STRIPE_WEBHOOK_SECRET || !sig) {
    return new Response('Webhook signature verification required', { status: 400 });
  }
  // Two endpoints deliver here: the platform endpoint (checkout, subscriptions,
  // call payments) and the Connect endpoint (account.updated for member
  // onboarding sync). Each has its own signing secret; accept either. The
  // Connect secret is optional so the platform path never depends on it.
  let valid = await verifyWebhookSignature(body, sig, env.STRIPE_WEBHOOK_SECRET);
  if (!valid && env.STRIPE_WEBHOOK_SECRET_CONNECT) {
    valid = await verifyWebhookSignature(body, sig, env.STRIPE_WEBHOOK_SECRET_CONNECT);
  }
  if (!valid) {
    return new Response('Invalid signature', { status: 400 });
  }

  let event;
  try { event = JSON.parse(body); }
  catch { return new Response('Invalid JSON', { status: 400 }); }

  console.log(`Webhook: ${event.type}`);

  switch (event.type) {
    case 'checkout.session.completed':
      await onCheckoutComplete(event.data.object, env);
      break;
    case 'customer.subscription.trial_will_end':
      await onTrialEnding(event.data.object, env);
      break;
    case 'customer.subscription.deleted':
      await onSubscriptionDeleted(event.data.object, env);
      break;
    case 'customer.subscription.updated':
      await onSubscriptionUpdated(event.data.object, env);
      break;
    case 'invoice.paid':
      await onInvoicePaid(event.data.object, env);
      break;
    case 'invoice.payment_failed':
      await onInvoicePaymentFailed(event.data.object, env);
      break;
    case 'account.updated':
      await onConnectAccountUpdated(event.data.object, env);
      break;
    case 'payment_intent.succeeded':
      await onCallPaymentSucceeded(event.data.object, env);
      break;
  }

  return new Response(JSON.stringify({ received: true }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

// Stripe signature scheme: header "t=<unix>,v1=<hex>[,v1=<hex>…]"; the signed
// payload is `${t}.${rawBody}`, HMAC-SHA256 keyed with the webhook secret.
// Fix 4: reject when t/v1 are missing or malformed, when the timestamp is more
// than 5 minutes from now in either direction (replay / clock-skew guard), and
// compare signatures in constant time. Multiple v1 values (secret rotation)
// are accepted if any one matches.
const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300; // 5 minutes, Stripe's default

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyWebhookSignature(payload, sigHeader, secret) {
  let timestamp = null;
  const signatures = [];
  for (const part of sigHeader.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || signatures.length === 0) return false;

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS) return false;

  const signedPayload = `${timestamp}.${payload}`;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signedPayload));
  const computed = Array.from(new Uint8Array(sig))
    .map(b => b.toString(16).padStart(2, '0')).join('');
  return signatures.some((expected) => timingSafeEqualHex(computed, expected));
}

async function onCheckoutComplete(session, env) {
  if (!env.KV_72) return;
  const creatorId = session.metadata?.creator_id;
  if (!creatorId) return;
  const creator = await getCreator(env, creatorId) || { userId: creatorId };

  // A caller just authorized a call — record the held PaymentIntent against the
  // room and surface the room so the creator can accept/join it.
  if (session.metadata?.kind === 'call') {
    const room = session.metadata.room;
    const s = await getSession(env, room);
    if (s) {
      s.paymentIntentId = session.payment_intent || s.paymentIntentId;
      s.status = 'authorized';
      s.authorizedAt = Date.now();
      await putSession(env, room, s);
    }
    await putCreator(env, creatorId, {
      ...creator,
      activeRoom: room,
      activeRoomToken: session.metadata.token || null,
      activeRoomAt: Date.now(),
      updatedAt: Date.now(),
    });
    return;
  }

  // A fan just bought VIP access — mark the code paid so it unlocks, and stamp the
  // draw number. The fund's share is already recorded on the record for auditing.
  if (session.metadata?.kind === 'vip') {
    const code = session.metadata.code;
    const raw = code ? await env.KV_72.get(`vip:${code}`) : null;
    if (raw) {
      const v = JSON.parse(raw);
      v.status = 'paid';
      v.paidAt = Date.now();
      v.paymentIntentId = session.payment_intent || null;
      v.drawNumber = v.drawNumber || String(10000 + Math.floor(Math.random() * 90000));
      await env.KV_72.put(`vip:${code}`, JSON.stringify(v));
    }
    return;
  }

  // Fix 7: the member completed the Keep it card-confirmation screen.
  if (session.metadata?.kind === 'keepit-setup') {
    await onKeepItSetupComplete(session, creator, env);
    return;
  }

  // Otherwise this is a (legacy) membership signup. Write the Fix 7 fields
  // and bring a trialing subscription under cancel-by-default.
  const withIds = {
    ...creator,
    stripeCustomerId: session.customer || creator.stripeCustomerId,
    stripeSubscriptionId: session.subscription || creator.stripeSubscriptionId,
    subscriptionId: session.subscription || creator.subscriptionId,
    subscriptionStarted: creator.subscriptionStarted || Date.now(),
  };
  if (session.subscription) {
    const sub = await stripe(env, 'GET', `/subscriptions/${session.subscription}`);
    await syncMembershipFromSubscription(env, withIds, sub, { enforceCancelDefault: true });
  } else {
    await putCreator(env, creatorId, { ...withIds, subscriptionStatus: 'active_trial', updatedAt: Date.now() });
  }
}

async function onTrialEnding(subscription, env) {
  if (!env.KV_72) return;
  const creator = await resolveCreatorForStripeObject(env, subscription);
  if (!creator) return;
  const updated = { ...creator, trialEndingSoon: true, updatedAt: Date.now() };
  // Stripe fires trial_will_end 3 days before trial end (day 27). Members who
  // already tapped Keep it or Let it cancel get no Keep it reminder.
  if (creator.membershipStatus === 'trial' && !creator.keepItAt && !creator.remindersSuppressed
      && creator.lastReminderKey !== 'trial-27' && creator.lastReminderKey !== 'trial-29') {
    await sendMemberNotice(env, updated, 'trial-27', {}, { lastReminderKey: 'trial-27' });
    return;
  }
  await putCreator(env, creator.userId, updated);
}

async function onSubscriptionUpdated(subscription, env) {
  if (!env.KV_72) return;
  const creator = await resolveCreatorForStripeObject(env, subscription);
  if (!creator) return;
  // Ignore updates for a superseded subscription (e.g. the old one after a
  // grace reactivation created a new subscription).
  const current = creator.stripeSubscriptionId || creator.subscriptionId;
  if (current && subscription.id && current !== subscription.id) return;
  await syncMembershipFromSubscription(env, creator, subscription, {});
}

async function onSubscriptionDeleted(subscription, env) {
  if (!env.KV_72) return;
  const creator = await resolveCreatorForStripeObject(env, subscription);
  if (!creator) return;
  const current = creator.stripeSubscriptionId || creator.subscriptionId;
  if (current && subscription.id && current !== subscription.id) return; // stale sub
  if (creator.membershipStatus === 'paused' || creator.membershipStatus === 'released') return;
  await pauseMembership(env, creator, {
    template: creator.membershipStatus === 'trial' ? 'trial-ended' : 'paused',
  });
}

async function onInvoicePaid(invoice, env) {
  if (!env.KV_72 || !invoice.subscription) return;
  const creator = await resolveCreatorForStripeObject(env, invoice);
  if (!creator) return;
  const current = creator.stripeSubscriptionId || creator.subscriptionId;
  if (current && invoice.subscription !== current) return;
  const updated = {
    ...creator,
    membershipStatus: 'active',
    subscriptionStatus: 'active',
    lastPaidAt: new Date().toISOString(),
    currentPeriodEnd: invoice.period_end ? new Date(invoice.period_end * 1000).toISOString() : creator.currentPeriodEnd || null,
    pausedAt: null,
    graceEndsAt: null,
    paymentFailedAt: null,
    pendingPauseAt: null,
    isOnline: creator.isOnline === false && creator.membershipStatus === 'paused' ? true : creator.isOnline,
    updatedAt: Date.now(),
  };
  // A payment-failure cancel is undone by payment; a member's own cancel is not.
  if (creator.paymentFailureCancel && !creator.memberCancelRequested) {
    await stripe(env, 'POST', `/subscriptions/${invoice.subscription}`, { cancel_at_period_end: false });
    updated.membershipCancelAtPeriodEnd = false;
  }
  updated.paymentFailureCancel = false;
  await putCreator(env, creator.userId, updated);
}

async function onInvoicePaymentFailed(invoice, env) {
  if (!env.KV_72 || !invoice.subscription) return;
  const creator = await resolveCreatorForStripeObject(env, invoice);
  if (!creator) return;
  const current = creator.stripeSubscriptionId || creator.subscriptionId;
  if (current && invoice.subscription !== current) return;
  // Deterministic pause-at-period-end: cancel_at_period_end=true now means
  // Stripe deletes the subscription at period end (-> paused) unless the
  // invoice pays first, in which case onInvoicePaid clears it. The daily
  // cron is the belt: it applies the pause if pendingPauseAt passes unpaid.
  const pendingPauseAt = invoice.period_end
    ? new Date(invoice.period_end * 1000).toISOString()
    : (creator.currentPeriodEnd || new Date().toISOString());
  await stripe(env, 'POST', `/subscriptions/${invoice.subscription}`, { cancel_at_period_end: true });
  const updated = {
    ...creator,
    paymentFailedAt: new Date().toISOString(),
    pendingPauseAt,
    paymentFailureCancel: true,
    membershipCancelAtPeriodEnd: true,
    updatedAt: Date.now(),
  };
  await sendMemberNotice(env, updated, 'payment-failed', { date: fmtDate(pendingPauseAt) });
}

// Synchronous Connect-status sync: fetch the account from Stripe and mirror
// charges/payouts/onboarding flags into KV. Belt to the account.updated
// webhook's suspenders — onboarding completion must never wait on webhook
// delivery timing (or on Connect-endpoint configuration) to become visible.
async function syncConnectStatus(env, creator) {
  if (!creator || !creator.stripeAccountId || !env.STRIPE_SECRET_KEY) return creator;
  try {
    const account = await stripe(env, 'GET', `/accounts/${creator.stripeAccountId}`);
    if (!account || account.error) return creator;
    const updated = {
      ...creator,
      onboardingComplete: account.details_submitted,
      chargesEnabled: account.charges_enabled,
      payoutsEnabled: account.payouts_enabled,
      updatedAt: Date.now(),
    };
    await putCreator(env, creator.userId, updated);
    return updated;
  } catch {
    return creator;
  }
}

async function onConnectAccountUpdated(account, env) {
  if (!env.KV_72) return;
  const userId = account.metadata?.user_id;
  if (!userId) return;
  const creator = await getCreator(env, userId);
  if (creator) {
    await putCreator(env, userId, {
      ...creator,
      onboardingComplete: account.details_submitted,
      chargesEnabled: account.charges_enabled,
      payoutsEnabled: account.payouts_enabled,
      updatedAt: Date.now(),
    });
  }
}

async function onCallPaymentSucceeded(paymentIntent, env) {
  if (!env.KV_72) return;
  const meta = paymentIntent.metadata || {};
  const creatorAccount = meta.creator_account;
  if (!creatorAccount) return;

  // Find creator by stripe account ID and update total earnings
  const list = await env.KV_72.list({ prefix: 'creator:' });
  for (const key of list.keys) {
    const raw = await env.KV_72.get(key.name);
    if (!raw) continue;
    const creator = JSON.parse(raw);
    if (creator.stripeAccountId === creatorAccount) {
      const earned = parseInt(meta.creator_earnings_cents || 0, 10);
      await putCreator(env, creator.userId, {
        ...creator,
        totalEarningsCents: (creator.totalEarningsCents || 0) + earned,
        totalCalls: (creator.totalCalls || 0) + 1,
        updatedAt: Date.now(),
      });
      break;
    }
  }
}

// ─── Call sessions — charge only when a call actually connects ────────────────
// The room page calls these. On a real connection we CAPTURE the held payment;
// on a no-show we CANCEL the authorization so the caller is never charged.
// All transitions are idempotent so duplicate webhooks / retries can't double-act.

function roomFromPath(path) {
  // /room/<room>  or  /room/<room>/connected  or  /room/<room>/void
  const seg = path.split('/').filter(Boolean); // ['room', <room>, ...]
  return decodeURIComponent(seg[1] || '');
}

async function getSession(env, room) {
  if (!env.KV_72 || !room) return null;
  const raw = await env.KV_72.get(`callsession:${room}`);
  return raw ? JSON.parse(raw) : null;
}

async function putSession(env, room, s) {
  if (!env.KV_72 || !room) return;
  await env.KV_72.put(`callsession:${room}`, JSON.stringify(s));
}

// Public status for the room page: safe fields only.
async function handleRoomStatus(env, room) {
  const s = await getSession(env, room);
  if (!s) throw new Error('room not found');
  return {
    room: s.room,
    name: s.name,
    amount: (s.amountCents / 100).toFixed(2),
    status: s.status,
  };
}

// Both parties are in the room → capture the held payment. Idempotent.
async function handleRoomConnected(request, env, room) {
  const body = await request.json().catch(() => ({}));
  const s = await getSession(env, room);
  if (!s) throw new Error('room not found');
  if (s.token && body.token && s.token !== body.token) throw new Error('invalid token');
  if (s.status === 'completed') return { ok: true, status: 'completed' }; // already captured
  if (s.status === 'voided') throw new Error('this call was cancelled');
  if (!s.paymentIntentId) throw new Error('payment not authorized yet');

  // Capture the authorization. payment_intent.succeeded then records earnings.
  const pi = await stripe(env, 'POST', `/payment_intents/${s.paymentIntentId}/capture`, {});
  s.status = 'completed';
  s.connectedAt = s.connectedAt || Date.now();
  s.completedAt = Date.now();
  await putSession(env, room, s);
  await clearCreatorActiveRoom(env, s.creatorId, room); // stop the dashboard ringing
  await maybeSendEarningsPrompt(env, s); // Fix 7: first-capture Keep it prompt

  // Burn the one-time new-member acquisition deal only on a completed join call.
  if (s.mode === 'join' && s.memberId) {
    const m = await getCreator(env, s.memberId);
    if (m && !m.acquisitionCallUsed) {
      await putCreator(env, s.memberId, { ...m, acquisitionCallUsed: true, acquisitionCallAt: Date.now(), updatedAt: Date.now() });
    }
  }
  return { ok: true, status: 'completed', paymentStatus: pi.status };
}

// No connection happened → release the hold. Idempotent; won't undo a capture.
async function handleRoomVoid(request, env, room) {
  const body = await request.json().catch(() => ({}));
  const s = await getSession(env, room);
  if (!s) throw new Error('room not found');
  if (s.token && body.token && s.token !== body.token) throw new Error('invalid token');
  if (s.status === 'completed') return { ok: false, status: 'completed' }; // too late — call connected
  if (s.status === 'voided') return { ok: true, status: 'voided' };
  if (s.paymentIntentId) {
    try { await stripe(env, 'POST', `/payment_intents/${s.paymentIntentId}/cancel`, {}); }
    catch (_) { /* already cancelled/expired — treat as voided */ }
  }
  s.status = 'voided';
  s.voidedAt = Date.now();
  await putSession(env, room, s);
  await clearCreatorActiveRoom(env, s.creatorId, room); // stop the dashboard ringing
  return { ok: true, status: 'voided' };
}

// Clear a creator's active-room pointer once its call resolves (captured/voided).
async function clearCreatorActiveRoom(env, creatorId, room) {
  if (!env.KV_72 || !creatorId) return;
  const c = await getCreator(env, creatorId);
  if (c && c.activeRoom === room) {
    await putCreator(env, creatorId, { ...c, activeRoom: null, activeRoomToken: null, updatedAt: Date.now() });
  }
}

// ─── Twilio voice — pay-gated: no paid session, no <Dial> ────────────────────
// The caller must enter the 6-digit access code issued after payment;
// handleVoiceVerify checks the paid session before bridging. There is
// deliberately no raw-forward test path in production (Fix 1, 2026-12-14).
async function handleVoice(request, env) {
  const form = await request.formData();
  const called = form.get('To') || '';
  const xml = (body) => new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`,
    { headers: { 'Content-Type': 'text/xml' } }
  );

  // Pay-gate: ask for the 6-digit access code the caller received after paying.
  const creator = await findCreatorByTwilioNumber(env, called);
  // Fix 7 (minimal voice change): a paused member's line never gathers a
  // code and never bridges. No session exists yet here, so nothing to void.
  if (creator && isMembershipPaused(creator)) {
    return xml(`<Say>${PAUSED_CALLER_MESSAGE}</Say><Hangup/>`);
  }
  const who = creator?.displayName ? ` with ${creator.displayName}` : '';
  return xml(
    `<Gather numDigits="6" action="/voice/verify?to=${encodeURIComponent(called)}" method="POST" timeout="15" finishOnKey="#">` +
    `<Say>You've got 72. Enter the six digit access code from your payment confirmation to connect${who}.</Say>` +
    `</Gather>` +
    `<Say>We didn't get a code. Goodbye.</Say>`
  );
}

// Caller entered their code → verify the paid session, then dial the member's phone.
async function handleVoiceVerify(request, env) {
  const url = new URL(request.url);
  const form = await request.formData();
  const digits = (form.get('Digits') || '').trim();
  const called = url.searchParams.get('to') || form.get('To') || '';
  const xml = (body) => new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`,
    { headers: { 'Content-Type': 'text/xml' } }
  );
  const reject = (msg) => xml(`<Say>${msg}</Say><Hangup/>`);

  if (!env.KV_72 || !digits) return reject('No code entered. Goodbye.');
  const raw = await env.KV_72.get(`callpass:${digits}`);
  if (!raw) return reject('That code is not valid. Goodbye.');
  const s = await getSession(env, JSON.parse(raw).room);
  if (!s) return reject('That code is not valid. Goodbye.');
  if (s.used) return reject('That code has already been used. Goodbye.');
  if (s.status === 'voided' || s.status === 'completed') return reject('This call is already closed. Goodbye.');
  if (!s.paymentIntentId) return reject('Your payment is not confirmed yet. Please wait a moment, then call again.');
  if (s.creatorTwilioNumber && called && s.creatorTwilioNumber !== called) {
    return reject('That code is not valid for this number. Goodbye.');
  }
  const forward = s.forwardNumber || (await getCreator(env, s.creatorId))?.forwardNumber;
  if (!forward) return reject('This number is not taking calls right now. Goodbye.');
  // Fix 7 (minimal voice change): if the member paused after this session was
  // authorized, void the hold instead of capturing/bridging.
  const sessionCreator = await getCreator(env, s.creatorId);
  if (sessionCreator && isMembershipPaused(sessionCreator)) {
    await voidSessionByRoom(env, s.room).catch(() => {});
    return reject(PAUSED_CALLER_MESSAGE);
  }

  // Spend the code so it can't be reused, then connect the two phones.
  s.used = true;
  s.dialStartedAt = Date.now();
  await putSession(env, s.room, s);
  await env.KV_72.delete(`callpass:${digits}`).catch(() => {});

  const callerId = s.creatorTwilioNumber || called;
  return xml(
    `<Say>Rope's open. Connecting you now.</Say>` +
    `<Dial callerId="${callerId}" action="/voice/status?room=${encodeURIComponent(s.room)}" method="POST" timeout="25">` +
    `<Number>${forward}</Number></Dial>`
  );
}

// Twilio reports how the dial ended → capture on a real connection, void otherwise.
async function handleVoiceStatus(request, env) {
  const url = new URL(request.url);
  const form = await request.formData();
  const room = url.searchParams.get('room');
  const status = form.get('DialCallStatus') || '';
  if (room) {
    if (status === 'completed') await captureSessionByRoom(env, room).catch(() => {});
    else await voidSessionByRoom(env, room).catch(() => {});
  }
  const msg = status === 'completed'
    ? 'Thanks for using 72. Goodbye.'
    : 'That call did not connect, so you were not charged. Goodbye.';
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${msg}</Say></Response>`,
    { headers: { 'Content-Type': 'text/xml' } }
  );
}

// Capture the held payment for a resolved session (shared by phone + room). Idempotent.
async function captureSessionByRoom(env, room) {
  const s = await getSession(env, room);
  if (!s || s.status === 'completed' || s.status === 'voided' || !s.paymentIntentId) return;
  await stripe(env, 'POST', `/payment_intents/${s.paymentIntentId}/capture`, {});
  s.status = 'completed';
  s.connectedAt = s.connectedAt || Date.now();
  s.completedAt = Date.now();
  await putSession(env, room, s);
  await clearCreatorActiveRoom(env, s.creatorId, room);
  await maybeSendEarningsPrompt(env, s); // Fix 7: first-capture Keep it prompt
  if (s.mode === 'join' && s.memberId) {
    const m = await getCreator(env, s.memberId);
    if (m && !m.acquisitionCallUsed) {
      await putCreator(env, s.memberId, { ...m, acquisitionCallUsed: true, acquisitionCallAt: Date.now(), updatedAt: Date.now() });
    }
  }
}

// Release the hold for a session that never connected. Idempotent; won't undo a capture.
async function voidSessionByRoom(env, room) {
  const s = await getSession(env, room);
  if (!s || s.status === 'completed' || s.status === 'voided') return;
  if (s.paymentIntentId) {
    try { await stripe(env, 'POST', `/payment_intents/${s.paymentIntentId}/cancel`, {}); } catch (_) {}
  }
  s.status = 'voided';
  s.voidedAt = Date.now();
  await putSession(env, room, s);
  await clearCreatorActiveRoom(env, s.creatorId, room);
}

async function findCreatorByTwilioNumber(env, number) {
  if (!env.KV_72 || !number) return null;
  const list = await env.KV_72.list({ prefix: 'creator:' });
  for (const k of list.keys) {
    const raw = await env.KV_72.get(k.name);
    if (raw) { const c = JSON.parse(raw); if (c.twilioNumber === number) return c; }
  }
  return null;
}

// ─── KV helpers ───────────────────────────────────────────────────────────────

async function getCreator(env, userId) {
  if (!env.KV_72) return null;
  const raw = await env.KV_72.get(`creator:${userId}`);
  return raw ? JSON.parse(raw) : null;
}

// ─── One-time TEST helper: finish Jane's Connect account + seed her in KV ─────
// Test-mode only. Accepts ToS, sets DOB, requests the Transfers capability
// (Stripe clears these instantly in test mode), then seeds creator:testcreator.
// Hit it once: GET /test/setup-jane?acct=acct_XXXX  (defaults to Jane's acct).
async function handleTestSetupJane(request, env) {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    throw new Error('Refusing to run: this endpoint only works on a TEST Stripe key (sk_test_…).');
  }
  const url = new URL(request.url);
  const acct = url.searchParams.get('acct') || 'acct_1TuZa1PxRH6hMZgu';

  // 1) Update the connected account — the test-mode requirement bypass.
  const account = await stripe(env, 'POST', `/accounts/${acct}`, {
    business_type: 'individual',
    tos_acceptance: { date: Math.floor(Date.now() / 1000), ip: '127.0.0.1' },
    individual: {
      first_name: 'Jane',
      last_name: 'Rivers',
      email: 'jane@test72.com',
      dob: { day: 1, month: 1, year: 1990 },
    },
    external_account: 'btok_us',
    capabilities: { transfers: { requested: true } },
  });

  // 2) Seed Jane into KV so the call flow can find her.
  const creator = {
    userId: 'testcreator',
    username: 'jane',
    displayName: 'Jane Rivers',
    stripeAccountId: acct,
    chargesEnabled: true,
    isOnline: true,
    pricePerCall: 20,
    forwardNumber: '+15555550100',
    subscriptionStatus: 'active_trial',
    acquisitionCallUsed: false,
  };
  await putCreator(env, 'testcreator', creator);

  const transfers = account.capabilities?.transfers || 'unknown';
  return {
    ok: true,
    message: transfers === 'active'
      ? 'Jane is READY — Transfers active and seeded into KV as creator:testcreator.'
      : `ToS accepted + transfers requested; capability now "${transfers}". Seeded into KV.`,
    account: acct,
    transfers,
    seeded: creator,
  };
}

async function putCreator(env, userId, data) {
  if (!env.KV_72) return;
  await env.KV_72.put(`creator:${userId}`, JSON.stringify(data));
}

// ─── Misc helpers ─────────────────────────────────────────────────────────────

function json(data, status, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function requireOwnerKey(request, env) {
  if (!env.OWNER_API_KEY) return; // not configured — skip
  const provided = request.headers.get('X-Owner-Key');
  if (provided !== env.OWNER_API_KEY) throw new Error('Unauthorized');
}

// ─── Front Desk call flow (per-member callMode='frontdesk') ───────────────────
// Instead of the caller dialing in with a code, WE place the call. The caller is rung
// into a lobby (a Twilio Conference, on hold, isolated); the member is rung as a "front
// desk" screen and presses 1 to accept; we bridge them and CAPTURE. Decline / no-answer
// → VOID. Reuses the same manual-capture money engine — 72% intact. See
// 72-CONFERENCE-CALL-BUILD.md. Inert unless a member sets callMode='frontdesk' AND the
// Twilio secrets are configured, so it can never touch the live 'code' flow.

const CONF_PREFIX = 'vr72conf-';

function xmlResp(body) {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`,
    { headers: { 'Content-Type': 'text/xml' } });
}

function apiBase(env) { return env.PLATFORM_API || 'https://api.velvetrope2you.com'; }

// Kicked off by frontdesk.html after checkout success. Rings the caller + the member.
async function handleCallStart(request, env) {
  const { room, token } = await request.json();
  const s = await getSession(env, room);
  if (!s) throw new Error('call session not found');
  if (s.token !== token) throw new Error('invalid token');
  if (s.callMode !== 'frontdesk') throw new Error('this call is not a front-desk call');
  if (s.status === 'voided' || s.status === 'completed') throw new Error('this call is already closed');
  // Fix 7: paused = nobody bridges, on every delivery mode. Void the hold.
  const fdCreator = await getCreator(env, s.creatorId);
  if (fdCreator && isMembershipPaused(fdCreator)) {
    await voidSessionByRoom(env, room).catch(() => {});
    throw httpError(403, PAUSED_CALLER_MESSAGE);
  }
  if (!s.paymentIntentId) return { ok: false, pending: true }; // payment webhook not in yet — retry
  if (s.dialStartedAt) return { ok: true, already: true };     // idempotent — don't double-ring
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) throw new Error('calling is not switched on yet');
  if (!s.callerNumber) throw new Error('no caller number on file');
  const forward = s.forwardNumber || (await getCreator(env, s.creatorId))?.forwardNumber;
  if (!forward) throw new Error('this member is not taking calls right now');
  const callerId = s.creatorTwilioNumber || env.PLATFORM_CALL_NUMBER;
  if (!callerId) throw new Error('no 72 number configured for this member');
  const api = apiBase(env);
  const r = encodeURIComponent(room);

  // 1) Ring the caller → lobby conference (on hold, isolated until the member accepts).
  const callerCall = await twilio(env, 'POST', '/Calls.json', {
    To: s.callerNumber, From: callerId,
    Url: `${api}/twiml/lobby?room=${r}`, Method: 'POST',
    StatusCallback: `${api}/call/caller-status?room=${r}`, StatusCallbackMethod: 'POST',
    StatusCallbackEvent: 'completed', TimeLimit: 3600,
  });
  // 2) Ring the member → the front-desk screen (press 1 to accept).
  const memberCall = await twilio(env, 'POST', '/Calls.json', {
    To: forward, From: callerId,
    Url: `${api}/twiml/frontdesk?room=${r}`, Method: 'POST',
    StatusCallback: `${api}/call/member-status?room=${r}`, StatusCallbackMethod: 'POST',
    StatusCallbackEvent: 'completed', Timeout: 25,
  });

  s.callerCallSid = callerCall.sid;
  s.memberCallSid = memberCall.sid;
  s.dialStartedAt = Date.now();
  s.status = 'ringing';
  await putSession(env, room, s);
  return { ok: true, ringing: true };
}

// TwiML router for the front-desk legs (Twilio POSTs here).
async function handleTwiml(request, env, path) {
  const room = new URL(request.url).searchParams.get('room') || '';
  const leg = path.split('/')[2] || '';
  if (leg === 'lobby') {
    const api = apiBase(env), r = encodeURIComponent(room);
    // Caller waits here (default hold music) until the member joins and starts the conference.
    return xmlResp(
      `<Say>One moment. Connecting your 72 call.</Say>` +
      `<Dial><Conference startConferenceOnEnter="false" endConferenceOnExit="true" beep="false">` +
      `${CONF_PREFIX}${room}</Conference></Dial>`
    );
  }
  if (leg === 'frontdesk') {
    const api = apiBase(env), r = encodeURIComponent(room);
    return xmlResp(
      `<Gather numDigits="1" action="${api}/twiml/accept?room=${r}" method="POST" timeout="20">` +
      `<Say>You've got 72. A paid call is waiting. Press 1 to open the rope.</Say>` +
      `</Gather>` +
      `<Redirect method="POST">${api}/twiml/decline?room=${r}</Redirect>`
    );
  }
  if (leg === 'accept') {
    const form = await request.formData().catch(() => null);
    const digit = form ? (form.get('Digits') || '') : '';
    if (digit !== '1') return await handleTwiml(request, env, '/twiml/decline');
    // Fix 7: re-check pause at accept time; void instead of capturing.
    const accSession = await getSession(env, room);
    const accCreator = accSession ? await getCreator(env, accSession.creatorId) : null;
    if (accCreator && isMembershipPaused(accCreator)) {
      await voidSessionByRoom(env, room).catch(() => {});
      return xmlResp(`<Say>${PAUSED_CALLER_MESSAGE}</Say><Hangup/>`);
    }
    // Member accepted → capture (idempotent) → bridge into the conference.
    await captureSessionByRoom(env, room).catch(() => {});
    return xmlResp(
      `<Say>Rope's open. Connecting you now.</Say>` +
      `<Dial><Conference startConferenceOnEnter="true" endConferenceOnExit="true" beep="false">` +
      `${CONF_PREFIX}${room}</Conference></Dial>`
    );
  }
  if (leg === 'decline') {
    await voidSessionByRoom(env, room).catch(() => {});
    await endCallerLobby(env, room);
    return xmlResp(`<Say>No call taken. Goodbye.</Say><Hangup/>`);
  }
  return xmlResp(`<Hangup/>`);
}

// Member call ended. If they never accepted (no-answer/busy/failed/declined) → void +
// release the caller. void is idempotent — a captured call is never undone.
async function handleMemberStatus(request, env) {
  const room = new URL(request.url).searchParams.get('room') || '';
  const form = await request.formData().catch(() => null);
  const status = form ? (form.get('CallStatus') || '') : '';
  if (['no-answer', 'busy', 'failed', 'canceled', 'completed'].includes(status)) {
    const s = await getSession(env, room);
    if (s && s.status !== 'completed') {
      await voidSessionByRoom(env, room).catch(() => {});
      await endCallerLobby(env, room);
    }
  }
  return xmlResp('');
}

// Caller leg ended and we never captured → the call didn't happen → void.
async function handleCallerStatus(request, env) {
  const room = new URL(request.url).searchParams.get('room') || '';
  const form = await request.formData().catch(() => null);
  const status = form ? (form.get('CallStatus') || '') : '';
  if (['completed', 'no-answer', 'busy', 'failed', 'canceled'].includes(status)) {
    const s = await getSession(env, room);
    if (s && s.status !== 'completed') await voidSessionByRoom(env, room).catch(() => {});
  }
  return xmlResp('');
}

// Send the still-held caller a "not charged" hangup when the member doesn't take the call.
async function endCallerLobby(env, room) {
  const s = await getSession(env, room);
  if (!s || !s.callerCallSid) return;
  try {
    await twilio(env, 'POST', `/Calls/${s.callerCallSid}.json`, {
      Twiml: `<?xml version="1.0" encoding="UTF-8"?><Response><Say>They didn't pick up, so you were not charged. Goodbye.</Say><Hangup/></Response>`,
    });
  } catch (_) {}
}
