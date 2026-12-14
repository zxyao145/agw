import { ProjectWorkspace } from "./project-workspace";
import { startView } from "./view";
import "./ui/styles.css";

startView(({ api, project, request }) => (
  <ProjectWorkspace api={api} project={project} request={request} />
));
