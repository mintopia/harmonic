import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(
  fileURLToPath(new URL('../web/src/components/ticket/LifecycleTimeline.tsx', import.meta.url)),
  'utf8',
);
const TICKET_PAGE = readFileSync(fileURLToPath(new URL('../web/src/components/TicketPage.tsx', import.meta.url)), 'utf8');
const TICKET_PAGE_DATA = readFileSync(fileURLToPath(new URL('../web/src/components/useTicketPageData.ts', import.meta.url)), 'utf8');

describe('LifecycleTimeline', () => {
  it('is an explicitly chronological audit view, separate from the attempt selector', () => {
    expect(SOURCE).toContain('audit trail');
    expect(SOURCE).toContain('Chronological lifecycle timeline');
    expect(SOURCE).toContain("Navigation is the sidebar's");
    expect(TICKET_PAGE).toContain('<LifecycleTimeline');
    expect(TICKET_PAGE_DATA).toContain('loadTimeline(task.id)');
  });

  it('carries a Lifecycle card header with the event count and the follow/tail control', () => {
    expect(SOURCE).toContain('Lifecycle');
    expect(SOURCE).toContain('events');
    expect(SOURCE).toContain('<FollowTail');
    expect(TICKET_PAGE).toContain('onToggleFollow');
  });
});
