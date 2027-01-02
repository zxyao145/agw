# Markdown

Edit and preview `.md` and `.markdown` files in AGW Desktop **0.6.6 or later**.

## Work with a document

Enable **Markdown** in **Settings → Extensions**, then open a document in **Files**. Use the viewer menu to switch between two views:

- **Mixed** lets you edit individual blocks in the formatted document.
- **Preview** renders the document, including Mermaid diagrams. Use the outline to jump to a heading.

If text appears garbled, open the encoding menu and choose **Reopen with Encoding…** to read the file with another encoding. **Save with Encoding…** writes the document using the selected encoding.

## Settings

Open **Settings → Extensions → Markdown** and use **Document font size** to adjust both views. Enabling **Load external images automatically** lets the viewer contact the websites that host images in the document.

## Build

Run `pnpm --filter @agw/extension-markdown build` from the `src` workspace. The extension directory is `src/extensions/markdown/dist`.
