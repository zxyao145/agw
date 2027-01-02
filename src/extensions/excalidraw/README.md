# Excalidraw

Open and edit `.excalidraw` drawings in AGW Desktop. The drawing stays in the project alongside the files it describes.

## Create or edit a drawing

1. Enable **Excalidraw** in **Settings → Extensions**. The extension requests permission to read and write project files.
2. In **Files**, open an existing drawing or create an empty `.excalidraw` file, such as `diagram.excalidraw`. An empty file opens as a blank canvas.
3. Select **Excalidraw** in the viewer menu, edit the drawing, and choose **Save** in the upper right.
4. Reopen the file to see the saved scene.

**Save** writes to the current project file. To edit a separate copy, duplicate the file in the project first. The canvas follows the Desktop theme.

## Build

From the `src` workspace, run:

```bash
pnpm --filter @agw/extension-excalidraw build
```

The extension directory is `src/extensions/excalidraw/dist`.
