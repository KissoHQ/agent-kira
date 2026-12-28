-- The web interface removes a contact that the agent added when the team gives its identity to another
-- one, once its requests and messages are moved: a contact that still has some cannot be deleted.
GRANT DELETE ON "contacts" TO "request_agent_app";
