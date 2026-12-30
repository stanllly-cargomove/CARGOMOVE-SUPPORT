import crypto from 'node:crypto';
import {embeddedImageParts} from './mail-content.js';
import { createPkce, noStore, requireAdmin, bodyOf } from '../_email.js';
import { decryptMailboxToken, encryptMailboxToken } from './token-encryption.js';
import { autoMailClient, autoMailConfiguration } from './configuration.js';
import { threadSignature } from './thread-signature.js';
import { recordAcceptedReply } from './delivery-receipt.js';
import { MailError } from './mail-error.js';
export { MailError } from './mail-error.js';
import { addressList, cleanMailHtml, fileParts, mailHtmlText, messageBodies, replyRecipients, richRawReply } from './mail-content.js';
import { loadReplyFiles } from './file-storage.js';

export const READ_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
export const MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/';

export function portalOrigin(env: NodeJS.ProcessEnv = process.env) {
  const appUrl = env.AUTO_MAIL_APP_URL?.replace(/\/$/, '');
  if (!appUrl) throw new MailError(503, 'Configure AUTO_MAIL_APP_URL on the server.');
  const parsed = new URL(appUrl);
  if (parsed.origin !== appUrl || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)))) {
    throw new MailError(503, 'AUTO_MAIL_APP_URL must be the HTTPS portal origin, or the local development origin.');
  }
  return appUrl;
}

export function oauthConfig(env: NodeJS.ProcessEnv = process.env) {
  const appUrl = portalOrigin(env);
  const clientId = env.AUTO_MAIL_GOOGLE_CLIENT_ID || env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = env.AUTO_MAIL_GOOGLE_CLIENT_SECRET || env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new MailError(503, 'Configure the Google OAuth client on the server.');
  return { appUrl, clientId, clientSecret, redirectUri: `${appUrl}/api/auto-mail/callback` };
}

export function checkOrigin(request: any) {
  if (request.headers?.origin !== portalOrigin()) throw new MailError(403, 'Open Auto Mail from its configured portal URL.');
}

export async function googleJson(url: string, init: RequestInit = {}) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  const data = await response.json().catch(() => ({}));
  if (response.status === 400 && data?.error === 'invalid_grant' && init.body instanceof URLSearchParams && init.body.get('grant_type') === 'refresh_token') {
    throw new MailError(409, 'Gmail authorization expired or was revoked. Reconnect Gmail to renew access.');
  }
  if (response.status === 403) {
    const reason = data?.error?.errors?.[0]?.reason;
    if (['rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded'].includes(reason)) {
      throw new MailError(429, 'Gmail request limit reached. Please retry later.');
    }
    if (reason === 'domainPolicy') throw new MailError(403, 'Google Workspace policy blocks Gmail access. Contact your Workspace administrator.');
    if (reason === 'accessNotConfigured' || data?.error?.details?.some?.((detail: any) => detail.reason === 'SERVICE_DISABLED')) {
      throw new MailError(503, 'Enable the Gmail API in the Google Cloud project used by Auto Mail, then retry.');
    }
  }
  if (!response.ok) throw new MailError(response.status === 401 || response.status === 403 ? 409 : 502,
    response.status === 401 || response.status === 403 ? 'Gmail access was denied. Check Gmail API access and reconnect with both read and send permissions.' : 'Gmail could not complete the request. Try again.');
  return data;
}

export async function accessToken(connection: any) {
  const config = oauthConfig();
  const tokens = await googleJson('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret,
      refresh_token: decryptMailboxToken(connection), grant_type: 'refresh_token' }),
  });
  if (!tokens.access_token) throw new MailError(409, 'Reconnect Gmail to renew access.');
  return String(tokens.access_token);
}

export const gmailGet = (token: string, path: string) => googleJson(GMAIL + path, { headers: { Authorization: `Bearer ${token}` } });
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
function dbCheck(error: any) { if (error) throw new MailError(503, 'Auto Mail database operation failed. Check the Milestone 2 migration and connection.'); }

export function header(message: any, name: string) {
  return String(message.payload?.headers?.find((h: any) => String(h.name).toLowerCase() === name.toLowerCase())?.value || '');
}

export function singleAddress(value: string) {
  if (/[\r\n]/.test(value)) throw new MailError(400, 'The email address is invalid.');
  const match = value.trim().match(/^(?:[^<>]*<([^<>]+)>|([^<>]+))$/);
  const address = (match?.[1] || match?.[2] || '').trim().toLowerCase();
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(address)) throw new MailError(400, 'This message has an unsupported sender address. Reply in Gmail.');
  return address;
}

export function presentThread(thread: any, email: string) {
  const messages = [...(thread.messages || [])].sort((a: any, b: any) => Number(a.internalDate) - Number(b.internalDate));
  return { id: thread.id, subject: header(messages[0] || {}, 'Subject') || '(No subject)',
    messages: messages.map((m: any) => { const bodies=messageBodies(m.payload||{});const allFiles=fileParts(m.payload||{});const images=embeddedImageParts(bodies.html,allFiles);const files=allFiles.filter(file=>!images.includes(file)); return ({ id: m.id, from: header(m, 'From'), to: header(m, 'To'), cc: header(m, 'Cc'), bcc: header(m, 'Bcc'),
      date: new Date(Number(m.internalDate)).toISOString(),
      outbound: (m.labelIds || []).includes('SENT') || (() => { try { return singleAddress(header(m, 'From')) === email; } catch { return false; } })(),
      body: (bodies.text || mailHtmlText(bodies.html)).slice(0,100000) || m.snippet || '(No message content.)', html: bodies.html,
      files: files.map(({partId,name,type,size})=>({partId,name,type,size})),
      inlineImages:images.map(({partId,name,type,size,contentId,contentLocation,disposition})=>({partId,name,type,size,contentId,contentLocation,disposition})),
      attachments: files.length>0,
    }); }) };
}

// Automated drafts require the latest incoming message. Manual actions may select any message in this thread.
export function replyContext(thread: any, email: string, expectedMessage: string, selected = false) {
  const messages = [...(thread.messages || [])].sort((a: any, b: any) => Number(a.internalDate) - Number(b.internalDate));
  const source = selected ? messages.find((message: any) => message.id === expectedMessage) : messages.at(-1);
  if (!source || source.id !== expectedMessage) throw new MailError(409, 'This conversation changed. Reload it before replying.');
  const outbound = (source.labelIds || []).includes('SENT') || singleAddress(header(source, 'From')) === email;
  if (!selected && outbound) throw new MailError(409, 'The latest message is already outgoing. Wait for a new incoming message or reply in Gmail.');
  const originalTo = outbound ? addressList(header(source, 'To')).filter(address => address !== email) : [];
  const recipient = outbound ? originalTo[0] : singleAddress(header(source, 'Reply-To') || header(source, 'From'));
  if (!recipient) throw new MailError(400, 'This message has no reply recipient.');
  if (recipient === email) throw new MailError(400, 'Cannot reply to the connected mailbox itself.');
  const messageId = header(source, 'Message-ID').trim();
  const subject = header(source, 'Subject');
  if (!/^<[^<>\s]+>$/.test(messageId) || /[\r\n]/.test(subject)) throw new MailError(400, 'This message cannot be safely threaded. Reply in Gmail.');
  const references = [...header(source, 'References').matchAll(/<[^<>\s]+>/g)].map(m => m[0]).slice(-15);
  const others = (name: string) => addressList(header(source, name)).filter(address => address !== email && address !== recipient);
  // Incoming reply-all addresses the sender directly; other participants are copied.
  // Following up on our own sent mail preserves its original To/CC placement.
  const to = outbound ? [...new Set([recipient, ...others('To')])] : [recipient];
  const cc = [...new Set([...(outbound ? [] : others('To')), ...others('Cc')])].filter(address => !to.includes(address));
  return { recipient, replyAll: {to, cc}, messageId, subject, references: [...references, messageId].join(' ') };
}

export function rawReply(email: string, context: ReturnType<typeof replyContext>, body: string, deliveryId: string, automated = false) {
  const subject = /^re:/i.test(context.subject) ? context.subject : `Re: ${context.subject}`;
  return Buffer.from([
    `From: ${singleAddress(email)}`, `To: ${singleAddress(context.recipient)}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
    `In-Reply-To: ${context.messageId}`, `References: ${context.references}`,
    `Message-ID: <auto-mail-${deliveryId}@${email.split('@')[1]}>`,
    ...(automated ? ['Auto-Submitted: auto-replied', 'X-Auto-Response-Suppress: All'] : []),
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(body).toString('base64').match(/.{1,76}/g)?.join('\r\n') || '',
  ].join('\r\n')).toString('base64url');
}

export async function connected(client: any) {
  const { data, error } = await client.from('gmail_connections').select('*').eq('id', 'system').maybeSingle();
  dbCheck(error);
  if (!data) throw new MailError(409, 'Connect Gmail first.');
  return data;
}

async function persistThread(client: any, connection: any, thread: any) {
  const view = presentThread(thread, connection.email);
  const saved = await client.from('conversations').upsert({ mailbox_id: connection.mailbox_id, gmail_thread_id: thread.id, subject: view.subject }, { onConflict: 'mailbox_id,gmail_thread_id' }).select('id').single();
  dbCheck(saved.error);
  if (view.messages.length) {
    const result = await client.from('messages').upsert(view.messages.map((m: any) => ({
      conversation_id: saved.data.id, mailbox_id: connection.mailbox_id, gmail_message_id: m.id,
      direction: m.outbound ? 'OUTBOUND' : 'INBOUND', sender_email: m.from, body_text: m.body, received_at: m.date,
    })), { onConflict: 'mailbox_id,gmail_message_id' });
    dbCheck(result.error);
  }
  return view;
}

export function createAutoMailHandler(action: 'connect' | 'callback' | 'threads' | 'thread' | 'reply') {
  return async (request: any, response: any) => {
    noStore(response);
    const session = requireAdmin(request, response);
    if (!session) return;
    const method = ['connect', 'reply'].includes(action) ? 'POST' : 'GET';
    if (request.method !== method) return response.status(405).json({ error: 'Method not allowed.' });
    try {
      if (method === 'POST') checkOrigin(request);
      const config = autoMailConfiguration();
      if (!config.ready) throw new MailError(503, config.message);
      const client = autoMailClient(config);
      if (action === 'connect') {
        const oauth = oauthConfig();
        // Verify encryption configuration before asking for consent.
        encryptMailboxToken('configuration-check');
        const state = crypto.randomBytes(32).toString('base64url');
        const pkce = createPkce();
        dbCheck((await client.from('oauth_states').delete().lt('expires_at', new Date().toISOString())).error);
        dbCheck((await client.from('oauth_states').insert({ state_hash: hash(state), pkce_verifier: pkce.verifier, admin_id: session.id, expires_at: new Date(Date.now() + 600000).toISOString() })).error);
        const query = new URLSearchParams({ client_id: oauth.clientId, redirect_uri: oauth.redirectUri, response_type: 'code',
          scope: `openid email ${READ_SCOPE} ${SEND_SCOPE} ${MODIFY_SCOPE}`, access_type: 'offline', prompt: 'consent select_account',
          state, code_challenge: pkce.challenge, code_challenge_method: 'S256' });
        return response.json({ authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?${query}` });
      }
      if (action === 'callback') {
        const oauth = oauthConfig();
        const state = typeof request.query?.state === 'string' ? request.query.state : '';
        const code = typeof request.query?.code === 'string' ? request.query.code : '';
        const saved = await client.from('oauth_states').delete().eq('state_hash', hash(state)).eq('admin_id', session.id).gt('expires_at', new Date().toISOString()).select('pkce_verifier').maybeSingle();
        if (saved.error || !saved.data || !code) throw new MailError(400, 'Gmail authorization was cancelled or expired. Return to Auto Mail and connect again.');
        const tokens = await googleJson('https://oauth2.googleapis.com/token', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: oauth.clientId, client_secret: oauth.clientSecret, redirect_uri: oauth.redirectUri,
            code, code_verifier: saved.data.pkce_verifier, grant_type: 'authorization_code' }),
        });
        const scopes = String(tokens.scope || '').split(' ');
        if (!tokens.access_token || !tokens.refresh_token || ![READ_SCOPE, SEND_SCOPE].every(s => scopes.includes(s))) throw new MailError(400, 'Approve both Gmail reading and sending permissions, then reconnect.');
        const identity = await googleJson('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: `Bearer ${tokens.access_token}` } });
        if (!identity.sub || identity.email_verified !== true) throw new MailError(400, 'Google could not verify the mailbox identity.');
        const email = singleAddress(identity.email);
        const profile = await gmailGet(tokens.access_token, 'profile');
        if (singleAddress(profile.emailAddress) !== email) throw new MailError(400, 'Gmail account identity did not match.');
        const mailbox = await client.from('mailboxes').upsert({ email, status: 'CONNECTED' }, { onConflict: 'email' }).select('id').single();
        dbCheck(mailbox.error);
        dbCheck((await client.from('gmail_connections').upsert({ id: 'system', mailbox_id: mailbox.data.id, google_subject: identity.sub,
          email, ...encryptMailboxToken(tokens.refresh_token), scopes, connected_by: session.id, connected_at: new Date().toISOString(), version: crypto.randomUUID() })).error);
        return response.redirect(302, `${oauth.appUrl}/admin?auto_mail=connected`);
      }
      const connection = await connected(client);
      if (![READ_SCOPE, SEND_SCOPE].every(s => connection.scopes.includes(s))) throw new MailError(409, 'Reconnect Gmail with read and send permissions.');
      const token = await accessToken(connection);
      if (action === 'threads') {
        const pageToken = typeof request.query?.pageToken === 'string' ? request.query.pageToken : '';
        const folder = request.query?.folder ?? 'inbox';
        const search = request.query?.q ?? '';
        if (pageToken.length > 1000 || !['inbox', 'sent', 'trash'].includes(folder) || typeof search !== 'string' || search.length > 500) throw new MailError(400, 'Invalid mailbox search or page.');
        const label = folder === 'sent' ? 'SENT' : folder === 'trash' ? 'TRASH' : 'INBOX';
        const knownHistory=request.query?.historyId;
        if(knownHistory!==undefined&&(typeof knownHistory!=='string'||!/^\d{1,50}$/.test(knownHistory)))throw new MailError(400,'Invalid mailbox refresh cursor.');
        const profile=await gmailGet(token,'profile');
        const historyId=String(profile.historyId||'');
        if(!pageToken&&!search.trim()&&knownHistory&&knownHistory===historyId)return response.json({notModified:true,historyId,mailbox:connection.email});
        const query = new URLSearchParams({ maxResults: '25', labelIds: label, ...(folder === 'trash' ? {includeSpamTrash:'true'} : {}), ...(search.trim() ? { q: search.trim() } : {}), ...(pageToken ? { pageToken } : {}) });
        // Sent pagination must follow outgoing messages: a thread's activity can
        // be bumped by a newly received reply long after our last send.
        const list = await gmailGet(token, `${folder === 'sent' ? 'messages' : 'threads'}?${query}`);
        const references = folder === 'sent'
          ? [...new Map((list.messages || []).map((m: any) => [m.threadId, { id: m.threadId }])).values()]
          : list.threads || [];
        const threads = await Promise.all(references.map(async (t: any) => {
          const thread = await gmailGet(token, `threads/${encodeURIComponent(t.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date`);
          const messages = [...(thread.messages || [])].sort((a: any, b: any) => (Number(a.internalDate) || 0) - (Number(b.internalDate) || 0));
          const latest = messages.filter((m: any) => m.labelIds?.includes(label)).at(-1) || messages.at(-1) || {};
          return { id: t.id, subject: header(messages[0] || {}, 'Subject') || '(No subject)', from: header(latest, 'From'), to: header(latest, 'To'), date: header(latest, 'Date'), timestamp: Number(latest.internalDate) || null, messageCount: messages.length, snippet: latest.snippet || t.snippet || '', unread: messages.some((m: any) => m.labelIds?.includes('UNREAD')) };
        }));
        if (folder === 'sent') threads.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        return response.json({ threads, nextPageToken: list.nextPageToken || null, resultSizeEstimate: list.resultSizeEstimate ?? null, folder, mailbox: connection.email, historyId });
      }
      const body = action === 'reply' ? await bodyOf(request) : {};
      const threadId = String(action === 'reply' ? body.threadId || '' : request.query?.id || '');
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)) throw new MailError(400, 'Invalid conversation.');
      if(action==='reply'&&body.sendAt!=null){
        if(body.connectionVersion!==connection.version)throw new MailError(409,'The connected mailbox changed. Reload Auto Mail.');
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(body.requestId||'')))throw new MailError(400,'Invalid send request.');
        const existing=await client.from('outbox_messages').select('id,status,actor_id,mailbox_id,reply_context').eq('id',body.requestId).maybeSingle();
        if(existing.error)throw new MailError(503,'Apply the scheduled replies migration in the Auto Mail database, then refresh.');
        if(existing.data){if(existing.data.actor_id!==session.id||existing.data.mailbox_id!==connection.mailbox_id||existing.data.reply_context?.threadId!==threadId)throw new MailError(409,'Scheduled reply request is unavailable.');return response.json({id:existing.data.id,status:existing.data.status});}
      }
      const thread = await gmailGet(token, `threads/${encodeURIComponent(threadId)}?format=full`);
      if (action === 'thread') {
        const view = await persistThread(client, connection, thread);
        const deliveries = await client.from('reply_deliveries').select('source_message_id,status').eq('mailbox_id', connection.mailbox_id).eq('gmail_thread_id', threadId);
        dbCheck(deliveries.error);
        const messages = view.messages.map(message => {
          let recipient = '', replyBlocked = '';
          let replyAll = {to: [] as string[], cc: [] as string[]};
          try { const context = replyContext(thread, connection.email, message.id, true); recipient = context.recipient; replyAll = context.replyAll; }
          catch (error) { replyBlocked = error instanceof MailError ? error.message : 'Reply in Gmail.'; }
          const delivery = deliveries.data?.find((item: any) => item.source_message_id === message.id);
          if (delivery) replyBlocked = delivery.status === 'SENT' ? 'A reply was already sent to this message. Reply to a newer message to follow up.' : 'A send is pending or its outcome is uncertain. Check Sent in Gmail before taking further action.';
          return {...message, recipient, replyAll, replyBlocked};
        });
        const latest = messages.at(-1);
        return response.json({ ...view, messages, recipient: latest?.recipient || '', replyBlocked: latest?.replyBlocked || '', replyAll: latest?.replyAll, mailbox: connection.email, connectionVersion: connection.version });
      }
      if (body.connectionVersion !== connection.version) throw new MailError(409, 'The connected mailbox changed. Reload Auto Mail.');
      const html=typeof body.bodyHtml==='string'?cleanMailHtml(body.bodyHtml):'';
      const message=html?mailHtmlText(html):typeof body.body==='string'?body.body.trim():'';
      if ((!message && !(Array.isArray(body.attachmentIds)&&body.attachmentIds.length)) || message.length>50000 || (typeof body.bodyHtml==='string'&&body.bodyHtml.length>200000)) throw new MailError(400,'Enter a reply of up to 50,000 characters or attach a file.');
      const context = replyContext(thread, connection.email, String(body.sourceMessageId || ''), true);
      if (body.recipient !== context.recipient) throw new MailError(409, 'The reply recipient changed. Reload the conversation.');
      const id = String(body.requestId || '');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw new MailError(400, 'Invalid send request.');
      const recipients=replyRecipients(body,context.recipient,connection.email);
      const files=await loadReplyFiles(client,body.attachmentIds,{id,actor:session.id,connection,threadId,sourceMessageId:String(body.sourceMessageId||'')});
      const rich=!!html||files.length>0||recipients.to.length>1||recipients.cc.length>0||recipients.bcc.length>0;
      const raw=rich?richRawReply(singleAddress(connection.email),context,recipients,message,html||cleanMailHtml('<p>'+message.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('\n','<br>')+'</p>'),files,id):rawReply(connection.email,context,message,id);
      const aiDraftId = body.aiDraftId == null ? null : String(body.aiDraftId);
      if (aiDraftId && !/^[0-9a-f-]{36}$/i.test(aiDraftId)) throw new MailError(400, 'Invalid AI draft reference.');
      const delivery = { id, mailbox_id: connection.mailbox_id, connection_version: connection.version,
        gmail_thread_id: threadId, source_message_id: body.sourceMessageId, recipient: context.recipient, body_text: message, requested_by: session.id,
        ai_draft_id: aiDraftId, conversation_hash: aiDraftId ? threadSignature(presentThread(thread, connection.email)) : null,
        subject: context.subject, customer_question: presentThread(thread, connection.email).messages.find(message => message.id === body.sourceMessageId && !message.outbound)?.body || '' };
      if(body.sendAt!=null){const {queueScheduledReply}=await import('./scheduled-reply.js');return response.json(await queueScheduledReply(client,connection,body,delivery,{to:recipients.to,cc:recipients.cc,bcc:recipients.bcc,html,attachments:files.map(({data,...meta})=>meta)},raw));}
      const claim = await client.rpc(rich?'claim_rich_reply':'claim_manual_reply', rich?{p_delivery:delivery,p_detail:{to:recipients.to,cc:recipients.cc,bcc:recipients.bcc,html,attachments:files.map(({data,...meta})=>meta)}}:{p_delivery:delivery});
      if(claim.error && ['PGRST202','42P01','42883'].includes(claim.error.code))throw new MailError(503,'Apply the rich replies migration in the separate Auto Mail database to send formatted replies, CC/BCC or attachments.');
      if (claim.error) throw new MailError(409, aiDraftId ? 'The AI draft or its KB sources changed, or this conversation already has a reply request. Reload the conversation and check Gmail before trying again.' : 'This message already has a reply request, or the mailbox changed. Refresh the conversation and check Sent in Gmail.');
      // Never retry a Gmail send. Network failures may occur after Gmail accepts it.
      try {
        const sent = await googleJson(GMAIL + 'messages/send', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw, threadId }) });
        if (!sent.id) throw new Error('Missing send receipt');
        const finished = await recordAcceptedReply(client, id, session.id, sent.id);
        if (!finished.saved) return response.json({ status: 'SENT', warning: 'Gmail accepted the reply, but the local receipt could not be saved. Check Gmail; do not resend.' });
        return response.json({ status: 'SENT', deliveryId: id, learningQueued: finished.learningQueued });
      } catch {
        await client.from('reply_deliveries').update({ status: 'UNKNOWN', finished_at: new Date().toISOString() }).eq('id', id);
        throw new MailError(409, 'The send outcome is uncertain. Check Sent in Gmail. Auto Mail will not resend this request.');
      }
    } catch (error) {
      const status = error instanceof MailError ? error.status : 503;
      const message = error instanceof MailError ? error.message : 'Auto Mail could not complete the request. Check the connection and try again.';
      if (action === 'callback') return response.status(status).send(message);
      return response.status(status).json({ error: message, ...(action==='reply'&&(status===400||(status===503&&request.body?.sendAt))?{canEditReply:true}:{}) });
    }
  };
}

export const gmailConnect = createAutoMailHandler('connect');
export const gmailCallback = createAutoMailHandler('callback');
export const gmailThreads = createAutoMailHandler('threads');
export const gmailThread = createAutoMailHandler('thread');
export const gmailReply = createAutoMailHandler('reply');
