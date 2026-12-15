import { errorMessage, startView } from "./view";
import { GitDialogContent, type GitDialogRequest } from "./workspace-dialog";
import "./ui/styles.css";

startView(({ api, project, request }) => (
  <GitDialogContent
    api={api}
    projectId={project.id}
    request={request.params as GitDialogRequest}
    onClose={(result) => {
      void api.ui
        .closeWorkspaceDialog(result)
        .catch((error: unknown) => api.ui.notify({ type: "error", message: errorMessage(error) }));
    }}
  />
));
