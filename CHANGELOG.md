# Changelog

## 1.11.0

**Performance**
- Pictures are laid out before the browser draws them for the first time; they no longer jump into place.
- Only pictures that a change concerns are looked at. Typing, menus and other plugins no longer cause scans of the whole page, and nothing runs while the page stands still.
- A paragraph with hundreds of pictures no longer takes time that grows with the square of their number.

**Links**
- Links in comments (`%%…%%`, `<!-- … -->`), front matter, indented code, math and escaped links are no longer mistaken for the picture on the page.
- When it isn't certain which link belongs to a picture, the note is left alone and a message says so.
- A dialog, upload or image editor that is open keeps hold of its link while the note is edited, synced or renamed.
- Reading a note takes time in proportion to its length, whatever is in it.

**Image editor**
- Rewritten so that the picture is kept in memory once: rotating, flipping and cropping no longer make copies, and closing the editor frees everything.
- Annotations stay editable after rotating, flipping and cropping; texts and numbers stay upright.
- A mosaic now really covers what is under it in pictures with a transparent background, and its cells are larger.
- Saving or copying applies a crop box that was adjusted but not confirmed.
- Very large pictures are edited at a reduced size, with a notice, instead of failing.

**Network and uploads**
- Requests have time limits; downloads are tried again after failures that may pass; messages say what went wrong.
- If an upload fails, the picture can be saved in the vault instead (also on phones and tablets).
- If the link is gone when an upload finishes, the new address is copied to the clipboard.
- The link check asks for each picture once, at most three at a time per server.

**Windows and Obsidian**
- Dialogs and controls close with the window they are in.
- Changing the language renames the commands at once.

**For developers**
- Unit tests, end-to-end tests in a real browser, CI, and a lint run with the older rules that Obsidian's review uses.

## 1.10.1

- Fixed: the settings page used a newer Obsidian API without a version check.

Older versions: see the [releases](https://github.com/pupu31415926-ux/obsidian-image-studio/releases).
