import type { ReactNode } from "react";
import { File } from "lucide-react";

const FileHeader = ({
  file,
  status,
  actions,
}: {
  file: string;
  /** 显示在文件名后，例如保存状态。Shown after the file name, such as the save status. */
  status?: ReactNode;
  actions?: ReactNode;
}) => {
  return (
    <div className="agw-file-header @container/file-header">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <File className="size-4 shrink-0 text-muted-foreground" />
          <span className="agw-file-title truncate text-sm font-semibold">
            {file.split(/[\\/]/).pop()}
          </span>
          {status}
        </div>
        <p className="agw-file-path mt-1 truncate text-xs text-muted-foreground">{file}</p>
      </div>
      {actions ? <div className="agw-file-actions agw-toolbar shrink-0">{actions}</div> : null}
    </div>
  );
};

export default FileHeader;
