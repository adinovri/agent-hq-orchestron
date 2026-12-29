import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/adapters/tmux.js', () => ({
  newSession: vi.fn(),
  sendKeys: vi.fn().mockResolvedValue(undefined),
  capturePane: vi.fn(),
  pasteText: vi.fn().mockResolvedValue(undefined),
  killSession: vi.fn(),
}))

import * as tmux from '../../src/adapters/tmux.js'
import { CodexAdapter } from '../../src/adapters/codex.js'

const handle = { tmuxName: 't1', claudeUuid: 'c', jsonlPath: '' }
const empty = '› earlier prompt\n\n• answer\n\n› Ask Codex to do anything\n'

describe('codex sendPrompt', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    ['its first line', '› first line\n\n  third line\n'],
    ['the placeholder for a long paste', '› [Pasted Content 1910 chars]\n'],
  ])('pastes several lines at once and presses Enter again while the row shows %s', async (_, row) => {
    vi.mocked(tmux.capturePane).mockResolvedValueOnce(row).mockResolvedValueOnce(row).mockResolvedValue(empty)
    const start = Date.now()
    await new CodexAdapter().sendPrompt(handle, 'first line\n\nthird line')
    expect(tmux.pasteText).toHaveBeenCalledExactlyOnceWith('t1', 'first line\n\nthird line')
    expect(tmux.sendKeys).toHaveBeenCalledTimes(2)
    // No waiting for text that a pane never shows on one line.
    expect(Date.now() - start).toBeLessThan(2_900)
  })
})
