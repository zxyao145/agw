import { Button } from "@agw/components";

export function EmptyWorkspace({ onNewConversation }: { onNewConversation(): void }) {
  return (
    <div className="agw-view-state agw-empty-workspace">
      <Button type="button" variant="outline" onClick={onNewConversation}>
        New conversation
      </Button>
    </div>
  );
}
