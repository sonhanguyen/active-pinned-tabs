import { each } from 'extra-promise'
import { retryUntil, anyOf, delay, maxRetries } from 'extra-retry'
import { isntEmptyArray, isntUndefined } from '@blackglory/prelude'

// --- Focus tracking (for protected focus moves) ---
let lastFocusedWindowId: number | null = null

// --- Pinned tab bookkeeping for close rescue ---
interface PinnedSnapshot {
  url: string
  cookieStoreId?: string
  wasActive?: boolean
}

const pinnedCache: Record<number, chrome.tabs.Tab> = {}
const activeTabByWindow: Record<number, number> = {}
const closedPinnedSnapshots: Record<number, PinnedSnapshot[]> = {}

// --- Initialization ---
void (async () => {
  try {
    const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] })
    if (w && w.type === 'normal' && typeof w.id === 'number') {
      lastFocusedWindowId = w.id
    }
  } catch {
    // ignore startup focus query
  }
  await refreshPinnedCache()

  // Startup recovery mitigation: if multiple windows, consolidate to current
  try {
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'] })
    if (wins.length > 1 && lastFocusedWindowId != null) {
      // Non-blocking; user can also trigger manually
      setTimeout(() => { void forceConsolidateToWindow(lastFocusedWindowId!) }, 500)
    }
  } catch {
    // ignore recovery consolidate
  }
})()

async function refreshPinnedCache() {
  try {
    const pinned = await chrome.tabs.query({ pinned: true, windowType: 'normal' })
    Object.keys(pinnedCache).forEach((k) => delete pinnedCache[+k])
    for (const t of pinned) {
      if (typeof t.id === 'number') {
        pinnedCache[t.id] = t
        if (t.active && typeof t.windowId === 'number') {
          activeTabByWindow[t.windowId] = t.id
        }
      }
    }
  } catch {
    // ignore
  }
}

// --- Focus change: move live pinned tabs (with active protection) ---
chrome.windows.onFocusChanged.addListener((newWindowId) => {
  if (newWindowId === chrome.windows.WINDOW_ID_NONE) {
    lastFocusedWindowId = null
    return
  }

  if (lastFocusedWindowId != null && lastFocusedWindowId !== newWindowId) {
    // Tabs cannot be edited when dragging; retry with small delay.
    retryUntil(
      anyOf(maxRetries(10), delay(100)),
      () => movePinnedTabsToWindow(newWindowId, lastFocusedWindowId)
    )
  }

  lastFocusedWindowId = newWindowId
})

// --- Track active tab per window (used for "active pinned" protection) ---
chrome.tabs.onActivated.addListener((info) => {
  activeTabByWindow[info.windowId] = info.tabId
})

// --- Snapshot pinned tabs when they are removed (especially on window close) ---
chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  const tab = pinnedCache[tabId]
  if (tab && tab.pinned) {
    const wasActive =
      (typeof tab.windowId === 'number' && activeTabByWindow[tab.windowId] === tabId) ||
      !!tab.active

    const snap: PinnedSnapshot = {
      url: tab.url || '',
      cookieStoreId: (tab as unknown as { cookieStoreId?: string }).cookieStoreId,
      wasActive,
    }

    if (removeInfo.isWindowClosing && typeof tab.windowId === 'number') {
      const wid = tab.windowId
      closedPinnedSnapshots[wid] = closedPinnedSnapshots[wid] || []
      closedPinnedSnapshots[wid].push(snap)

      // Persist to storage for robust recovery (mitigates TTL races)
      void chrome.storage.local.get({ pendingPinnedRescues: {} }).then((data) => {
        const rescues = data.pendingPinnedRescues || {}
        rescues[wid] = rescues[wid] || []
        rescues[wid].push(snap)
        void chrome.storage.local.set({ pendingPinnedRescues: rescues })
      })

      // Short TTL for in-memory (window close should be fast)
      setTimeout(() => {
        if (closedPinnedSnapshots[wid]) {
          closedPinnedSnapshots[wid] = closedPinnedSnapshots[wid].filter(
            (s) => s.url !== snap.url
          )
        }
      }, 1500)
    }
  }

  delete pinnedCache[tabId]
  // Active tracking for closed window will naturally age out
})

// --- Update cache on creation / pin state changes ---
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.pinned && typeof tab.id === 'number') {
    pinnedCache[tab.id] = tab
  }
})

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.pinned !== undefined || tab.pinned) {
    if (tab.pinned && typeof tab.id === 'number') {
      pinnedCache[tab.id] = tab
    } else if (typeof tab.id === 'number') {
      delete pinnedCache[tab.id]
    }
  }
})

// --- Window closed: recreate pinned tabs from snapshots (the key fix) ---
chrome.windows.onRemoved.addListener((removedWindowId) => {
  void handleWindowRemoved(removedWindowId)
})

// --- Consolidate command (escape hatch mitigation for "all active" scattered state) ---
chrome.commands.onCommand.addListener((command) => {
  if (command === 'consolidate-pinned') {
    chrome.windows.getLastFocused({ windowTypes: ['normal'] }, (w) => {
      if (w && w.id != null) {
        void forceConsolidateToWindow(w.id)
      }
    })
  }
})

async function handleWindowRemoved(removedWindowId: number): Promise<void> {
  try {
    const normalWindows = await chrome.windows.getAll({ windowTypes: ['normal'] })
    if (normalWindows.length === 0) {
      lastFocusedWindowId = null
      delete closedPinnedSnapshots[removedWindowId]
      return
    }

    // 1. Try to rescue pinned tabs that lived in the closed window (via snapshots)
    // Robust: read from storage + in-memory (mitigates races)
    const storageData = await chrome.storage.local.get({ pendingPinnedRescues: {} })
    const storageSnaps: PinnedSnapshot[] = (storageData.pendingPinnedRescues || {})[removedWindowId] || []
    const snaps = [...(closedPinnedSnapshots[removedWindowId] || []), ...storageSnaps]
    delete closedPinnedSnapshots[removedWindowId]

    // Clean storage for this window
    if (storageData.pendingPinnedRescues) {
      delete storageData.pendingPinnedRescues[removedWindowId]
      await chrome.storage.local.set({ pendingPinnedRescues: storageData.pendingPinnedRescues })
    }

    // Pick target window
    let targetId: number | undefined
    try {
      const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] })
      if (last && typeof last.id === 'number' && last.id !== removedWindowId && last.type === 'normal') {
        targetId = last.id
      }
    } catch {
      // ignore - we'll fall back to first remaining window
    }

    if (!targetId) {
      targetId = normalWindows.find((w) => w.id !== removedWindowId && w.type === 'normal')?.id
    }

    if (targetId != null && snaps.length > 0) {
      for (const snap of snaps) {
        // Mitigation: ALWAYS recreate on close (even if wasActive). The "stay with window"
        // protection is primarily for live focus/deactivate yanks. On close the window
        // is gone, so rescue to prevent loss and aid consolidation.
        if (!snap.url) continue

        if (await hasPinnedWithUrl(targetId, snap.url)) continue

        try {
          const createProps: chrome.tabs.CreateProperties = {
            windowId: targetId,
            url: snap.url,
            pinned: true,
            active: false,
          }
          if (snap.cookieStoreId) {
            (createProps as Record<string, unknown>).cookieStoreId = snap.cookieStoreId
          }
          await chrome.tabs.create(createProps)
        } catch (e) {
          console.warn('[active-pinned-tabs] failed to recreate pinned tab', e)
        }
      }
    }

    // 2. Also run the live move for any pinned tabs that were already in other windows
    //    (this helps if some pinned tabs existed across windows)
    if (targetId != null) {
      await movePinnedTabsToWindow(targetId, removedWindowId)
      lastFocusedWindowId = targetId
    }
  } catch (err) {
    console.warn('[active-pinned-tabs] window removed handling failed', err)
  }
}

// --- Focus path: move currently live pinned tabs ---
async function movePinnedTabsToWindow(
  targetWindowId: number,
  deactivatingWindowId: number | null = null
): Promise<void> {
  try {
    const targetWindow = await chrome.windows.get(targetWindowId)
    if (targetWindow.type !== 'normal') return
  } catch {
    return
  }

  const tabs = await getPinnedTabs()

  const tabsToMove = tabs.filter((tab) => {
    if (tab.windowId === targetWindowId) return false
    if (
      deactivatingWindowId != null &&
      tab.windowId === deactivatingWindowId &&
      tab.active
    ) {
      // Do not yank a pinned tab that is the active tab in the window losing focus/being closed.
      return false
    }
    return true
  })

  const tabIds = tabsToMove.map((x) => x.id).filter(isntUndefined)
  if (!isntEmptyArray(tabIds)) return

  await chrome.tabs.move(tabIds, {
    windowId: targetWindowId,
    index: 0,
  })

  // Re-pin after move
  await each(tabIds, pinTab)

  // Firefox order correction (see upstream issue #2)
  await each(tabsToMove, async (tab) => {
    if (tab.id != null) {
      await setTabIndex(tab.id, tab.index)
    }
  })
}

async function getPinnedTabs(): Promise<chrome.tabs.Tab[]> {
  return await chrome.tabs.query({
    pinned: true,
    windowType: 'normal',
  })
}

async function pinTab(id: number): Promise<void> {
  await chrome.tabs.update(id, { pinned: true })
}

async function setTabIndex(id: number, index: number): Promise<void> {
  await chrome.tabs.move(id, { index })
}

// Duplicate prevention helper (mitigation for duplicate pinned tabs)
async function hasPinnedWithUrl(windowId: number, url: string): Promise<boolean> {
  try {
    const norm = (u: string) => u.split('#')[0].split('?')[0] // basic normalize
    const existing = await chrome.tabs.query({ windowId, pinned: true })
    return existing.some((t) => t.url && norm(t.url) === norm(url))
  } catch {
    return false
  }
}

// Force consolidate all pinned to the given window (escape hatch for scattered state)
async function forceConsolidateToWindow(targetWindowId: number) {
  const allPinned = await getPinnedTabs()
  const toMove = allPinned.filter((t) => t.windowId !== targetWindowId && t.id != null)

  if (toMove.length === 0) return

  // Filter dups (ids computed via unique below)
  const unique = []
  for (const t of toMove) {
    if (t.url && !(await hasPinnedWithUrl(targetWindowId, t.url))) {
      unique.push(t)
    }
  }
  if (unique.length === 0) return

  const moveIds = unique.map((t) => t.id!).filter(Boolean)
  if (moveIds.length) {
    await chrome.tabs.move(moveIds, { windowId: targetWindowId, index: 0 })
    await each(moveIds, pinTab)
  }
}
