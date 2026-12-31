# KeepNotes Web

Open, read, edit and save `.keepnote` files from a laptop. It is a static page: all code runs in your browser, there is no server and nothing is uploaded. Notes are kept in this browser's storage on this computer.

## Publish on GitHub Pages
1. Create a repository and put these files at the top level (`index.html`, `app.js`, `store.js`, `style.css`, `.nojekyll`).
2. Settings > Pages > Source: "Deploy from a branch", pick `main` and `/ (root)`.
3. Open `https://<your-name>.github.io/<repo>/`. (Pages needs HTTPS, which the encryption in the browser requires.)

## Use
- **Open a file:** the 📂 button, or drag a `.keepnote` file onto the page. It is added as a new notebook ("... (imported)" if the name is taken).
- **Tables:** drag from one cell to another to select just that block of cells (Shift+click also works). Fill, borders, text settings (⚙ Properties), Delete and the insert and delete row/column buttons then apply to that block; inserting rows or columns adds as many as are selected.
- **Save as…:** opens a window with the file name and where it will be saved. In Chrome and Edge, *Choose location…* (or Save) opens your computer's save window to pick the folder. Other browsers can only use their downloads folder (the window says so and how to make the browser ask each time). On Android the phone's own save screen shows the folder and name.
- **Formatting a block of cells:** with a block selected (drag, or Table Options › Select row / Select column / Select table), Bold, Italic, Underline, colours, alignment and font settings apply to every cell in it. Bold, Italic and Underline follow the first cell: if it isn't bold everything becomes bold, otherwise bold is removed everywhere.
- **Where attachments go:** Attach, Picture and similar buttons put the file at your text cursor, or where you last clicked on an empty part of the page.
- **Pictures and attached files:** Picture, Attach, Audio file, Video, a pasted picture or a file dragged in from your computer each become their own object on the page. Click one to select it, then drag it anywhere (the ✥ handle does the same on a touch screen). Drop it on text to put it inside that text, or on empty page space to make it a free object again. The bar above a selected item saves a copy or removes it, double-click also saves a copy, and Undo reverses a move.
- **Edit:** works like the phone app, including passwords on notebooks, groups and pages. The 🎨 button changes the theme.
- **Save:** the ⬇ button next to a notebook downloads a `.keepnote` file. Saving is what moves your work back to the phone; there is no live sync.
- Locked items stay encrypted in the file. Unlocked content is readable text, and notebook/group names are never encrypted.

## Things to know
- Notes live in the browser's storage for that site. Clearing site data, or using a private window, erases them, so save files often.
- Do not put real, private notebooks on a shared or public computer.
- Anyone who finds your site address sees only the empty app, never your notes.
- A forgotten lock password cannot be recovered.

## Autosave to a file (Google Drive / OneDrive)
Open the 💾 menu and choose **Autosave to a file…**, then pick a `.keepnote` file inside your Google Drive or OneDrive folder. KeepNotes rewrites that file a few seconds after every change and the Drive / OneDrive app syncs it. The app itself never goes online. A ☁ note at the bottom right shows the state. If the file was changed by something else (for example another device), autosave pauses and asks before replacing it.  Works in Chrome and Edge on a computer. After reopening the page, click the ☁ note once to allow the file again.

If the file you choose already has a notebook in it, KeepNotes asks whether to **open** it (the file is left untouched) or replace it with the current notebook.

The ☁ button in the header shows the autosave status (Saved 10:32 / Saving… / Paused / Failed). Click it for the file name, the last save time, Save now and Stop. When a file you pick already has notes, you are asked to open it (safe) or replace it, and replacing needs a second confirmation.

## Unlock with fingerprint or a passkey
Open the 🔒 menu of a notebook, group or page that has a password and choose **Unlock with fingerprint** (Android) or **Unlock with passkey** (computer). Enter the password once. From then on the unlock window has a button that opens it with your fingerprint or passkey. The password is still the real key: it keeps working, and it is needed on another device, after a reinstall, if you add a fingerprint to the phone (that turns the shortcut off), or after changing the password (which also turns it off). Anyone who can unlock the phone with their fingerprint, or the computer, can open that item on this device, so leave it off for notes that need the most protection. On the web it needs a recent Chrome, Edge or Safari over https and a passkey that supports the PRF feature (Windows Hello, Touch ID, many phones and security keys).

## Read-only mode
The 📖 button in the header switches read-only mode on or off. While it is on, you can read, scroll, search, copy, open links and switch pages, but typing, drawing, moving or resizing boxes, adding or deleting pages and groups, and renaming are blocked, so nothing changes by accident. It stays on after you close the app until you switch it off.

## Read-only switch and locking
The **Read only** switch in the header corner turns read-only mode on (green) or off. A 🔓 in front of an unlocked notebook, group or page locks it again with one click, and a **🔒 Lock now** button in the header locks everything that is unlocked. Unlocked items also lock by themselves after 5 minutes without use (any click, key press, scroll or touch counts as use).

## Opening a notebook turns autosave on
When you open a `.keepnote` file with the 📂 Open button (or by dropping it on the page in Chrome or Edge), KeepNotes keeps that same file up to date automatically; there is nothing to switch on. A file that is already open is not opened twice. If the file is read-only, or the browser does not support it (Firefox, Safari), it opens as a copy without autosave. On Android, files opened from other apps (for example by tapping them in a file manager) open without autosave; use 📂 Open inside KeepNotes for that.

The autosave status is also shown at the bottom left of the window ("Autosaved to Team.keepnote at 10:32 ✓"). Click it for details.

A thin line across the very top of the window shows autosave at work: a green light sweeps across while it is saving, a steady green line flashes when it is done, and amber or red means waiting or a problem.

The autosave status is always shown (header corner and bottom left). It is greyed out and says "Autosave off" while the notebook is not being saved to a file; click it to turn autosave on.

Autosave by default: the first time you edit a notebook that is not saved to a file, autosave turns itself on if the notebook was saved to a file before; otherwise a bar asks once ("Turn on autosave…") so you can pick the file (a browser or phone only allows writing to a file you chose). Notebooks opened with 📂 Open are autosaved right away.

## v47
- Autosave writes only when something actually changed (never while just browsing in read-only mode).
- Zoom: pinch to zoom on phones/tablets. The Android app also shows − / % / + zoom buttons.
- Faster: page content is stored separately (the database upgrades itself automatically on first launch), only the edited box is re-serialised, and history/autosave work is throttled for big pages.

## v48
- After unlocking with the password, you are asked once whether to turn on fingerprint/passkey unlock ("Not now" / "Don't ask again" / "Turn on").
- Once on, the fingerprint prompt appears automatically when you open the locked item; the password box is the fallback.

## v49
- Right-click (long-press on phones) a page: Rename, Delete, Cut, Copy, Paste, Move or Copy… (Ctrl+Alt+M), New Page (Ctrl+Alt+N), Move Up, Move Down, Show Page Versions.
- Pages keep the order you give them; new pages go to the end of the group.

## v50
- Fixed: header buttons (Read only, notebook, autosave) turned pale and unreadable on hover.

## v64
- Phones: the ribbon is one slim row. The notebook name button opens a menu that now also holds Save, Theme, Open, Read only, Lock now and the autosave status. Each ribbon group is a drop-down button.

## v65
- Header: Save, Theme, Open, Read only, Lock now and the autosave status are in the notebook-name menu on every screen size.
- Ribbon on screens wider than 700 px: one line of icons (hover for names); groups that do not fit move into the "⋯" menu. Phones keep one drop-down button per group.

## v66
- A cloud icon on the ribbon shows the autosave state: green with a tick when saved, moving arrow while saving, amber when waiting or paused, red on failure, grey when off. Click it for details.

## v67
- Notebook button is one dark colour and turns lighter only while its menu is open.
- Save, Theme, Open, Read only and the autosave status in that menu are plain until hovered.

## v68
- The ✕ on a group tab is now a ⋯ button that opens the group menu (the same one as right-click). Delete is inside it and still asks first.

## v69
- Fixed: the ⋯ button on a group tab opened its menu and closed it again at once (focus moving into the menu closed it).

## v70
- **Recycle Bin:** deleting a page or group no longer asks; it moves to the Recycle Bin for 30 days, with an Undo button. Open it from the notebook-name menu (🗑). Restore, delete forever or empty it. Locked items stay encrypted in the bin. Notebooks are still deleted for good, after a confirm.
- **Search:** filter by all notebooks / this notebook / this group, by tag and by date; matches are marked in the results and highlighted on the page (▲ ▼ or F3 to step, Esc to clear). Highlighting uses the CSS Custom Highlight API (Chromium / Android WebView).
- **Print / Save as PDF:** page menu or Ctrl+P for a page, group menu for a whole group. Wide pages are scaled to the paper width.
- **Paste:** pictures on the clipboard are inserted (and shrunk); Word lists become real bulleted / numbered lists, Word's default fonts and junk are dropped; pictures Word links by file path are replaced by the clipboard's copy.
- **Long groups:** the page list shows 100 pages at a time and loads more as you scroll (or "Show more"); the open page is always listed.
- No database change (still version 2).
- **Many groups:** when the group tabs do not fit the screen they fold into one button on the left showing the open group's name (📁 ▾). Tap it for the list of all groups; ⋯ next to it opens that group's menu.
- **Autosave permission:** before Chrome's own "Save changes to …?" question, KeepNotes now shows a clear message that the notebook will be autosaved to that file and that the browser will ask once.
- **Autosave icon:** the ribbon cloud now stays animated for about a second while saving, so quick saves are visible too.
- **Zoom below 100% (Android):** − goes down to 50% in 10% steps and + steps back up; the percent button returns to 100%. Only the page is drawn smaller (it lays out wider, so more fits); the header, ribbon, tabs and the zoom buttons keep their size. Pinch-zoom still works above 100%.
- **Read-only bar and bottom status text** now fit narrow screens (they wrap instead of being cut off).
- **GROUPS rail** on the left, like PAGES on the right: opens a list of all groups with ⋯ menus and "＋ New group".
- **Right-click in a table** shows the table actions (cut/copy/paste, insert and delete rows and columns, select row/column/table, no fill, header row, borders, properties). Read-only mode keeps the browser's own menu.
- **GROUPS tab moved to the right**, above PAGES in a teal colour; both start where the page starts.
- GROUPS / PAGES tabs are smaller and more compact.
- **Read-only bar** shows for about 4 seconds when Read only is turned on (and again if you try to edit), then hides itself.
- **Read only is remembered with the notebook:** switching Read only (or theme / page colour) on or off is now written into the .keepnote file straight away, so it comes back the same way when you open the file again, including on another device.
