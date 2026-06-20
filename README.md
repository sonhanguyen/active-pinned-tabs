# Active Pinned Tabs (enhanced)

![active-pinned-tabs-logo]

When this extension is enabled, pinned tabs will be automatically moved to the current window.

You can pin frequently used tabs (music player, email, IM, etc.) and use them in multiple windows without having to switch to the window where the tab was originally pinned.

## Enhancements (this version) + Risk Mitigations

- **Window close support**: When a window is closed and it is not the last remaining normal window, pinned tabs are moved/recreated to the newly active/remaining window. *Always rescued on close even if active (loss risk mitigated).*
- **Respect active pinned tab**: If the window losing focus (live deactivate) currently has a pinned tab selected as its active tab, that pinned tab stays with the window instead of being yanked away.
- **Robustness mitigations**:
  - Snapshots persisted to `chrome.storage.local` (eliminates timing races).
  - Duplicate prevention on move/create.
  - "Consolidate pinned tabs" command (default Ctrl+Shift+P / Cmd+Shift+P) — forces all pinned to current window, ignoring active protection (escape hatch for "stuck scattered" state).
  - Startup / recovery consolidation when multiple windows detected.
  - Extra fields snapshotted for better recreate fidelity.

### Important behavior note on "scattered" state
If you leave a different pinned tab as the *active/selected* tab in each window, focus changes will protect them all and they will not auto-consolidate. This is by design (you are "using" them as active in those windows).

**How to consolidate**:
- In a window, switch away from its active pinned tab to another tab, then focus a different window.
- Or use the **Consolidate command** (Ctrl/Cmd+Shift+P) at any time to force everything to the current window.

These changes (and mitigations) address common complaints (close loss, shifting, permanent scatter) while keeping the requested behaviors. See upstream issues #3, #4, #6 for history.

Upstream / original author: [BlackGlory/active-pinned-tabs](https://github.com/BlackGlory/active-pinned-tabs)

[active-pinned-tabs-logo]: src/assets/images/icon-128.png

## Supported browsers and platforms
- [x] [Chrome]
- [x] [Edge]
- [x] [Firefox] (old version [#5])

[Chrome]: https://chrome.google.com/webstore/detail/dldplpmpobeolcmolanaafacfcggjlpf
[Firefox]: https://addons.mozilla.org/firefox/addon/active-pinned-tabs/
[Edge]: https://microsoftedge.microsoft.com/addons/detail/ijmacamlecnnaidemmhdbicmallgnple
[#5]: https://github.com/BlackGlory/active-pinned-tabs/issues/5

## Screenshot
![](res/screenshot.png)
