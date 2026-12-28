// Routed through the single Express Vercel function.
import {
  bodyOf,
  configuredClient,
  createRawMessage,
  EMAIL_ATTACHMENT_BUCKET,
  decryptRefreshToken,
  exchangeRefreshToken,
  noStore,
  requireAdmin,
  emailHtmlToText,
  sanitizeEmailHtml,
  validateTemplateAttachments,
  verifyPreviewToken,
} from '../_email.js';
import { serviceRoleKey, supabaseUrl } from '../../api/_runtime.js';
import { isEmailTemplateForRegistration } from '../../src/utils/registrationEmailTemplates.js';
import { normalizeEmailRecipients } from '../../shared/email-recipients.js';

export default async function sendEmail(request: any, response: any) {
  noStore(response);
  if (request.method !== 'POST') return response.status(405).json({ error: 'Method not allowed.' });
  const session = requireAdmin(request, response);
  if (!session) return;
  const client = configuredClient(response);
  if (!client) return;
  const body: Record<string, unknown> = await bodyOf(request).catch(() => ({}));
  const previewToken = String(body.previewToken || '');
  const token = verifyPreviewToken(previewToken, session);
  if (!token) return response.status(400).json({ error: 'The email preview expired. Generate a new preview.' });

  let recipient: string;
  try {
    recipient = normalizeEmailRecipients(body.recipient);
  } catch (error) {
    return response.status(400).json({ error: error instanceof Error ? error.message : 'A valid recipient is required.' });
  }
  const subject = String(body.subject || '').trim();
  const messageBody = sanitizeEmailHtml(String(body.body || ''));
  if (!subject || /[\r\n]/.test(subject) || subject.length > 998) return response.status(400).json({ error: 'A valid subject is required.' });
  if (!emailHtmlToText(messageBody) || messageBody.length > 100_000) return response.status(400).json({ error: 'A valid email body is required.' });

  const [userResult, templateResult, connectionResult] = await Promise.all([
    client.from('external_user_access').select('id,email,company_id,status,rejection_reason,email_status').eq('id', token.userId).maybeSingle(),
    client.from('email_templates').select('id,name,version,active,trigger_status,registration_type,rejection_reason,port_id,template_code,legacy_fallback,attachments').eq('id', token.templateId).maybeSingle(),
    client.from('gmail_connections').select('*').eq('id', 'system').eq('status', 'ACTIVE').maybeSingle(),
  ]);
  const readError = userResult.error || templateResult.error || connectionResult.error;
  if (readError) return response.status(502).json({ error: readError.message });
  const user = userResult.data;
  const template = templateResult.data;
  const connection = connectionResult.data;
  if (!user || !['DONE', 'REJECTED'].includes(user.status)) return response.status(409).json({ error: 'The user registration must still be DONE or REJECTED.' });
  if (user.status === 'DONE' || (user.status === 'REJECTED' && token.portId)) {
    if (!user.company_id) return response.status(409).json({ error: 'This user has no linked Company Registration.' });
    let companyQuery = client.from('registration_submissions').select('port_id')
      .eq('company_id', user.company_id).eq('registration_type', 'COMPANY');
    if (user.status === 'DONE') companyQuery = companyQuery.eq('status', 'DONE');
    const companyResult = await companyQuery;
    if (companyResult.error) return response.status(502).json({ error: companyResult.error.message });
    if (!companyResult.data?.length) return response.status(409).json({ error: user.status === 'DONE' ? 'Register the linked company before sending the acceptance email.' : 'This user has no linked Company Registration port for a rejection code.' });
    const companyPortIds = companyResult.data.map((submission: { port_id: string }) => ['jh-pg-ics', 'jh-pg-depot'].includes(submission.port_id) ? 'johor-port' : submission.port_id);
    if (!token.portId || !companyPortIds.includes(token.portId)) return response.status(409).json({ error: user.status === 'DONE' ? 'The registered company ports changed. Generate a new acceptance preview.' : 'The linked company ports changed. Generate a new rejection preview.' });
  }
  if (!template?.active || template.version !== token.templateVersion) return response.status(409).json({ error: 'The email template changed. Generate a new preview.' });
  if (!isEmailTemplateForRegistration(template, 'COMPANY')) return response.status(409).json({ error: 'Select a company acceptance or rejection code for User Registration.' });
  if (template.trigger_status !== user.status || (user.status === 'REJECTED' && template.rejection_reason && template.rejection_reason !== user.rejection_reason)) {
    return response.status(409).json({ error: 'The registration status or rejection reason changed. Generate a new preview.' });
  }
  if (template.template_code && token.portId) {
    const { data: assigned, error: assignmentError } = await client.from('email_template_ports').select('port_id').eq('template_id', template.id).eq('port_id', token.portId).maybeSingle();
    if (assignmentError) return response.status(502).json({ error: assignmentError.message });
    if (!assigned) return response.status(409).json({ error: 'This code is no longer assigned to the selected port. Generate a new preview.' });
  }
  if (template.template_code && !token.portId && !template.legacy_fallback) return response.status(409).json({ error: 'The selected port is missing. Generate a new preview.' });
  if (!connection) return response.status(409).json({ error: 'Connect a Gmail account before sending.' });
  if (user.email_status === 'SENDING') return response.status(409).json({ error: 'This email is already being sent.' });

  let attachmentMetadata;
  try {
    attachmentMetadata = validateTemplateAttachments(template.attachments || []);
  } catch (error) {
    return response.status(409).json({ error: error instanceof Error ? error.message : 'The template attachments are invalid.' });
  }

  const { data: claimed, error: claimError } = await client
    .from('external_user_access')
    .update({ email_status: 'SENDING' })
    .eq('id', user.id)
    .neq('email_status', 'SENDING')
    .select('id')
    .maybeSingle();
  if (claimError || !claimed) return response.status(409).json({ error: claimError?.message || 'This email is already being sent.' });

  const { data: log, error: logError } = await client.from('email_logs').insert({
    external_user_id: user.id,
    template_id: template.id,
    template_name: template.name,
    template_version: template.version,
    port_id: token.portId || null,
    template_code: template.template_code,
    recipient,
    subject,
    attachments: attachmentMetadata,
    sent_by: session.id,
    sent_by_email: session.email,
    status: 'SENDING',
  }).select('id').single();
  if (logError) {
    await client.from('external_user_access').update({ email_status: 'FAILED', email_sent: 0 }).eq('id', user.id);
    return response.status(502).json({ error: logError.message });
  }

  let errorCode = 'ATTACHMENT_DOWNLOAD_FAILED';
  let message = 'Check the attachments in Registration Templates. An attachment could not be downloaded or its size changed.';
  let deliveryStatus = 'NOT_SENT';
  try {
    if (attachmentMetadata.length && (!supabaseUrl || !serviceRoleKey)) throw new Error('Supabase Storage is not configured.');
    const attachments = [];
    let downloadedBytes = 0;
    for (const attachment of attachmentMetadata) {
      const encodedPath = attachment.path.split('/').map(encodeURIComponent).join('/');
      const fileResponse = await fetch(`${supabaseUrl}/storage/v1/object/${EMAIL_ATTACHMENT_BUCKET}/${encodedPath}`, {
        signal: AbortSignal.timeout(15_000),
        headers: { apikey: serviceRoleKey!, Authorization: `Bearer ${serviceRoleKey}` },
      });
      if (!fileResponse.ok) throw new Error(`Attachment is unavailable: ${attachment.name}`);
      const contentLength = Number(fileResponse.headers.get('content-length') || 0);
      // Content-Length can describe compressed bytes. Always verify the decoded file below.
      if (!fileResponse.headers.has('content-encoding') && contentLength && contentLength !== attachment.size) {
        throw new Error(`Attachment size changed: ${attachment.name}`);
      }
      const data = Buffer.from(await fileResponse.arrayBuffer());
      downloadedBytes += data.length;
      if (downloadedBytes > 15 * 1024 * 1024) throw new Error('Template attachments exceed the 15 MB total limit.');
      if (data.length !== attachment.size) throw new Error(`Attachment size changed: ${attachment.name}`);
      attachments.push({ ...attachment, data });
    }
    errorCode = 'GMAIL_TOKEN_DECRYPT_FAILED';
    message = 'Cannot read the saved Gmail credentials. Check the token encryption key or reconnect Gmail.';
    const refreshToken = decryptRefreshToken(connection);
    errorCode = 'GMAIL_TOKEN_REFRESH_FAILED';
    message = 'Gmail authentication failed. Check the registration Gmail connection.';
    const accessToken = await exchangeRefreshToken(refreshToken, 10_000);
    errorCode = 'MESSAGE_PREPARATION_FAILED';
    message = 'Could not prepare the email. Check the sender and template.';
    const raw = createRawMessage(connection.email, recipient, subject, messageBody, attachments);
    errorCode = 'GMAIL_SEND_UNCERTAIN';
    deliveryStatus = 'UNKNOWN';
    message = 'Gmail did not confirm delivery. Check Gmail Sent before retrying.';
    const gmailResponse = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
    });
    const gmailMessage = await gmailResponse.json().catch(() => ({}));
    if (!gmailResponse.ok || !gmailMessage.id) {
      const status = gmailResponse.status;
      if (status >= 400 && status < 500 && status !== 408) {
        errorCode = `GMAIL_HTTP_${status}`;
        deliveryStatus = 'NOT_SENT';
        const reason = gmailMessage.error?.errors?.[0]?.reason;
        const hint = status === 429 || ['rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded'].includes(reason)
          ? 'Sending limit reached. Try again later.'
          : status === 401 || status === 403 ? 'Check Gmail permissions and reconnect the account.'
          : 'Check the recipients and template attachments.';
        message = `Gmail rejected the email (HTTP ${status}). ${hint}`;
      }
      throw new Error(errorCode);
    }
    const sentAt = new Date().toISOString();
    const records = await Promise.allSettled([
      client.from('email_logs').update({
        status: 'SENT',
        sent_at: sentAt,
        gmail_message_id: String(gmailMessage.id),
        gmail_thread_id: gmailMessage.threadId ? String(gmailMessage.threadId) : null,
      }).eq('id', log.id),
      client.from('external_user_access').update({ email_status: 'SENT', email_sent: 1 }).eq('id', user.id),
    ]);
    const warning = records.some(record => record.status === 'rejected' || record.value.error)
      ? 'Email sent, but the delivery record could not be saved. Do not resend.' : undefined;
    response.json({ status: 'SENT', sentAt, gmailMessageId: gmailMessage.id, warning });
  } catch (error) {
    if (errorCode === 'GMAIL_TOKEN_REFRESH_FAILED' && error instanceof Error) {
      if (error.message === 'invalid_grant') {
        errorCode = 'GMAIL_RECONNECT_REQUIRED';
        message = 'Gmail authorization expired or was revoked. Reconnect the registration Gmail account.';
      } else if (['invalid_client', 'gmail_oauth_not_configured'].includes(error.message)) {
        errorCode = 'GMAIL_OAUTH_CONFIG_INVALID';
        message = 'Check the registration Gmail OAuth client ID and secret.';
      }
    }
    console.error('User registration email failed:', errorCode);
    await Promise.all([
      client.from('email_logs').update({ status: 'FAILED', error_code: errorCode, error_message: message }).eq('id', log.id),
      client.from('external_user_access').update({ email_status: 'FAILED', email_sent: 0 }).eq('id', user.id),
      errorCode.startsWith('GMAIL_') && client.from('gmail_connections').update({ last_error_code: errorCode }).eq('id', 'system'),
    ]);
    response.status(502).json({ error: message, errorCode, deliveryStatus });
  }
}
