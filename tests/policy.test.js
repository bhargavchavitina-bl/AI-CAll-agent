import { describe, expect, it } from 'vitest';
import {
  SYSTEM_PROMPT,
  checkPolicyViolations,
  enforcePolicyOnResponse,
  sanitizeSpokenText,
} from '../rag/policy.js';

describe('Agent policy rules', () => {
  it('embeds required non-fabrication, diagnosis, privacy, and spoken style rules in SYSTEM_PROMPT', () => {
    expect(SYSTEM_PROMPT).toContain('I cannot confirm a local outage yet');
    expect(SYSTEM_PROMPT).toContain('at most 3 possible causes');
    expect(SYSTEM_PROMPT).toContain('NEVER use markdown');
    expect(SYSTEM_PROMPT).toContain('Never suggest changing APN settings');
  });

  it('strips markdown, bullets, tables, and URLs for spoken TTS output', () => {
    const raw =
      '## Possible Causes\n- **Indoor loss** near walls\n1. Check https://example.com/status for updates\n| col | val |';
    const clean = sanitizeSpokenText(raw);

    expect(clean).not.toContain('##');
    expect(clean).not.toContain('**');
    expect(clean).not.toContain('https://');
    expect(clean).not.toContain('|');
    expect(clean).toContain('Indoor loss near walls');
  });

  it('neutralizes unverified city quality claims such as "Vizag is always slow at night"', () => {
    const res = enforcePolicyOnResponse(
      'Vizag is always slow at night because of congestion.',
      { hasVerifiedNetworkStatus: false }
    );

    expect(res.violations).toContain('unverified_quality_claim');
    expect(res.text.toLowerCase()).not.toContain('vizag is always slow at night');
    expect(res.text).toContain('exact locality');
  });

  it('removes unverified restoration ETAs when network status is unknown', () => {
    const res = enforcePolicyOnResponse(
      'Your tower is down right now. Service will be restored in 45 minutes.',
      { hasVerifiedNetworkStatus: false }
    );

    expect(res.violations).toContain('unverified_outage_or_eta');
    expect(res.text).not.toContain('45 minutes');
    expect(res.text).toContain('cannot confirm a local outage or restoration time yet');
  });

  it('permits verified outage status when hasVerifiedNetworkStatus is true', () => {
    const violations = checkPolicyViolations(
      'An official operator advisory confirms service will be restored in 45 minutes.',
      { hasVerifiedNetworkStatus: true }
    );
    expect(violations).not.toContain('unverified_outage_or_eta');
  });

  it('redacts phone numbers or emails if accidentally echoed', () => {
    const res = enforcePolicyOnResponse(
      'I noted your number +91 98765 43210 and email test@example.in.',
      { hasVerifiedNetworkStatus: false }
    );
    expect(res.piiRedacted).toBe(2);
    expect(res.text).not.toContain('98765');
    expect(res.text).not.toContain('test@example.in');
  });
});
