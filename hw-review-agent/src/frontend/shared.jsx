// UI pieces shared by the Jira issue panel (index.jsx) and the Confluence macro (macro.jsx),
// so a verdict or a severity looks the same wherever an engineer meets it.
//
// UI Kit only renders components exported by @forge/react (no <div>, <table>, etc.).
import React from 'react';
import { Badge, Inline, Lozenge, Text } from '@forge/react';

/** Verdict -> Lozenge appearance. */
export const STATUS_APPEARANCE = { PASS: 'success', PASS_WITH_WARNINGS: 'moved', FAIL: 'removed' };

/** Finding severity -> Lozenge appearance. */
export const SEVERITY_APPEARANCE = { critical: 'removed', major: 'moved', minor: 'new', info: 'default' };

/** Headroom row state -> [Lozenge appearance, word]. */
export const HEADROOM_STATE = { ok: ['success', 'margin'], tight: ['moved', 'tight'], below: ['removed', 'past limit'] };

/** Revision verdict -> [Lozenge appearance, text]. */
export const REVISION_VERDICT = {
  REGRESSIONS: ['removed', 'NEW FINDINGS'],
  IMPROVED_STILL_OPEN: ['moved', 'IMPROVED, STILL OPEN'],
  ALL_RESOLVED: ['success', 'ALL RESOLVED'],
};

/** "PASS_WITH_WARNINGS" -> "PASS WITH WARNINGS". */
export const label = (s) => String(s).replace(/_/g, ' ');

/** Verdict lozenge plus "2 critical · 3 major · …" counters. `section` needs { status, counts }. */
export function Verdict({ section }) {
  const c = section.counts;
  return (
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Lozenge appearance={STATUS_APPEARANCE[section.status] ?? 'default'} isBold>
        {label(section.status)}
      </Lozenge>
      <Text>
        <Badge appearance="removed">{c.critical}</Badge> critical <Badge appearance="primary">{c.major}</Badge> major{' '}
        <Badge>{c.minor}</Badge> minor <Badge appearance="added">{c.pass}</Badge> passed
      </Text>
    </Inline>
  );
}
