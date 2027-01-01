import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OutboundMessage } from '../src/pipeline';
import { RESEND_USER_AGENT, resendSend, sendEmail } from '../src/send';

const msg: OutboundMessage = { stream: 'leads', to: 'amira@example.com', toName: 'Amira Khan', subject: 'Received', text: 'Body text', listUnsubscribe: 'https://api.example.com/unsubscribe?e=a&t=b' };
const sender = { email: 'hello@mail.sharjeelhashmat.com', name: 'Sharjeel Hashmat' };

interface Call { url: string; init: RequestInit }
const calls: Call[] = [];
function stub(status = 200, body: unknown = { id: 'r-1' }) {
  calls.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  });
}
afterEach(() => vi.unstubAllGlobals());

describe('resendSend', () => {
  it('posts plain text with from, to, reply_to and List-Unsubscribe', async () => {
    stub();
    const r = await resendSend('re_test', sender, 'hello@sharjeelhashmat.com', msg);
    expect(r.provider_id).toBe('r-1');
    const c = calls[0]!;
    expect(c.url).toBe('https://api.resend.com/emails');
    expect((c.init.headers as Record<string, string>).authorization).toBe('Bearer re_test');
    expect((c.init.headers as Record<string, string>)['user-agent']).toBe(RESEND_USER_AGENT);
    const p = JSON.parse(c.init.body as string);
    expect(p).toMatchObject({ from: 'Sharjeel Hashmat <hello@mail.sharjeelhashmat.com>', to: ['amira@example.com'], subject: 'Received', text: 'Body text', reply_to: 'hello@sharjeelhashmat.com' });
    expect(p.headers['List-Unsubscribe']).toBe('<https://api.example.com/unsubscribe?e=a&t=b>');
    expect(p.html).toBeUndefined();
  });
  it('omits the unsubscribe header when the message has none', async () => {
    stub();
    await resendSend('k', sender, 'r@x.com', { ...msg, listUnsubscribe: undefined });
    expect(JSON.parse(calls[0]!.init.body as string).headers).toBeUndefined();
  });
  it('strips characters that could break the From header', async () => {
    stub();
    await resendSend('k', { email: sender.email, name: 'Evil"\r\nBcc: x <y>' }, 'r@x.com', msg);
    const from = JSON.parse(calls[0]!.init.body as string).from as string;
    expect(from).not.toMatch(/[\r\n"]/);
    expect(from.endsWith(' <hello@mail.sharjeelhashmat.com>')).toBe(true);
  });
  it('throws on a provider error without leaking the body', async () => {
    stub(422, { message: 'domain not verified' });
    await expect(resendSend('k', sender, 'r@x.com', msg)).rejects.toThrow('email_provider_422');
  });
});

describe('sendEmail', () => {
  it('sends through Resend only, and refuses without a key', async () => {
    stub();
    await sendEmail('a', sender, 'r@x.com', msg);
    expect(calls.map((c) => c.url)).toEqual(['https://api.resend.com/emails']);
    await expect(sendEmail(undefined, sender, 'r@x.com', msg)).rejects.toThrow('no_email_key');
    await expect(sendEmail('', sender, 'r@x.com', msg)).rejects.toThrow('no_email_key');
    expect(calls).toHaveLength(1);
  });
});

// PR 2c item 1d: every provider call has an 8 s timeout; Resend carries Idempotency-Key = the outbox row id; an answer
// without a message id is a failure (no 'unknown' receipt).
describe('send: timeout, idempotency key, receipt id', () => {
  it('resend: AbortSignal on the fetch and Idempotency-Key when given', async () => {
    stub();
    await resendSend('k', sender, 'r@x.com', msg, 'outbox-id-1');
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h['idempotency-key']).toBe('outbox-id-1');
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });
  it('a 2xx answer without an id throws no_provider_id', async () => {
    stub(200, {});
    await expect(resendSend('k', sender, 'r@x.com', msg)).rejects.toThrow('no_provider_id');
  });
  it('the timeout is 8 seconds', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    stub();
    await sendEmail('a', sender, 'r@x.com', msg, 'k1');
    expect(spy).toHaveBeenCalledWith(8000);
    spy.mockRestore();
  });
});
