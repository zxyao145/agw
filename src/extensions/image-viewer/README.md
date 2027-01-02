# Image Viewer

Inspect project images in AGW Desktop. The status bar shows the pixel dimensions, file size, and zoom level. The extension requests read access to project files.

## Inspect an image

Enable **Image Viewer** in **Settings → Extensions**. Open an image in **Files** and select **Image** in the viewer menu.

- Choose **Fit** to see the whole image or **Actual size** to inspect it at 100%.
- To zoom around the pointer, hold **Command** on macOS or **Ctrl** on Windows and Linux while scrolling. The **Zoom in** and **Zoom out** controls change the scale in steps.
- Drag an enlarged image to pan. At 300% and above, the viewer displays individual pixels without smoothing.

## Supported files

The viewer opens `.png`, `.apng`, `.jpg`, `.jpeg`, `.jfif`, `.gif`, `.webp`, `.avif`, `.bmp`, `.ico`, and `.svg` files.

## Build

Run `pnpm --filter @agw/extension-image-viewer build` from the `src` workspace. The extension directory is `src/extensions/image-viewer/dist`.
