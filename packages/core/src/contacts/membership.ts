import { and, eq, isNotNull, isNull, or } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { contacts, projectContacts, projects } from "../db/schema.ts";

// Whether the contact with this email works on the project with this key, both still active. An
// application that embeds the widget for one project can then only vouch for the people of that
// project.
export async function worksOnProjectByEmail(
  db: Database,
  email: string,
  projectKey: string,
): Promise<boolean> {
  const [link] = await db
    .select({ projectId: projectContacts.projectId })
    .from(projectContacts)
    .innerJoin(contacts, eq(contacts.id, projectContacts.contactId))
    .innerJoin(projects, eq(projects.id, projectContacts.projectId))
    .where(
      and(
        eq(contacts.email, email.trim().toLowerCase()),
        eq(projects.key, projectKey.trim().toUpperCase()),
        isNull(contacts.disabledAt),
        isNull(projects.archivedAt),
      ),
    )
    .limit(1);
  return link !== undefined;
}

// Whether the application of a project may vouch for this email: the one of a person who works on the
// project, or of a person the team did not add. Never the one of a contact of another project, of a
// member of the team, nor of a disabled contact.
export async function canVouchFor(
  db: Database,
  email: string,
  projectKey: string,
): Promise<boolean> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.key, projectKey.trim().toUpperCase()), isNull(projects.archivedAt)));
  if (project === undefined) {
    return false;
  }
  const [managed] = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(
      and(
        eq(contacts.email, email.trim().toLowerCase()),
        or(eq(contacts.selfRegistered, false), isNotNull(contacts.disabledAt)),
      ),
    );
  return managed === undefined || worksOnProjectByEmail(db, email, projectKey);
}

// Whether the team added an active contact with this email. One the agent added is not known by the
// company: they share the limits of the strangers.
export async function isContactEmail(db: Database, email: string): Promise<boolean> {
  const [contact] = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(
      and(
        eq(contacts.email, email.trim().toLowerCase()),
        eq(contacts.selfRegistered, false),
        isNull(contacts.disabledAt),
      ),
    );
  return contact !== undefined;
}
