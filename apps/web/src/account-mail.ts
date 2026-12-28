import {
  type AccountMailbox,
  type Database,
  openAccountMailbox,
  type Sealer,
} from "@request-agent/core";

import { submissionsPort } from "./account-checks.ts";
import { type MailWatch, watchMail } from "./mail-watch.ts";
import type { Mailer, MailerSettings } from "./mailer.ts";

// How the links of the accounts leave.
export interface AccountMail {
  send: Mailer["send"];
  // Start of the links. Set by the installation, never read from a request, whose Host header a
  // stranger chooses (OWASP Forgot Password Cheat Sheet).
  origin: string;
  // Whether the mail server signs KIRA in, whoever the next email is for.
  answers: MailWatch["answers"];
  // The mailbox, as told to the administrators.
  address?: string;
  source: "SITE" | "INSTALLATION";
}

// The mailbox given by the settings of the installation.
export type InstalledMail = Pick<AccountMail, "send" | "origin" | "address"> & {
  // Signs in to the mail server without sending anything, so a wrong password shows at once.
  check?: () => Promise<void>;
};

export interface AccountMailChoice {
  // The mailbox in use. Undefined when there is none: no email is sent, and an administrator gives the
  // passwords.
  current: () => Promise<AccountMail | undefined>;
  // Whether the installation gave one, used when none is given in the web interface.
  isInstalled: boolean;
  // Whether the one saved in the web interface cannot be read: the one of the installation is used.
  isUnreadable: () => boolean;
  // Since when no email could leave.
  failingSince: () => string | undefined;
  // Reads the choice again, once an administrator changed it.
  changed: () => void;
}

export interface AccountMailOptions {
  db: Database;
  sealer?: Sealer;
  installed?: InstalledMail;
  // Start of the links of a mailbox given in the web interface.
  origin?: string;
  createMailer: (settings: MailerSettings) => Mailer;
  onError: (error: unknown) => void;
}

export const senderSettings = ({
  address,
  smtpHost,
  password,
}: AccountMailbox): MailerSettings => ({
  host: smtpHost,
  port: submissionsPort,
  user: address,
  password,
  from: address,
  allowClear: false,
});

interface Loaded {
  mail?: AccountMail & Pick<MailWatch, "failingSince">;
  isUnreadable: boolean;
}

// The mailbox that an administrator gave in the web interface, or the one of the installation. Kept in
// memory, since the web interface runs once: a page asks nothing more of the database.
export function createAccountMail(options: AccountMailOptions): AccountMailChoice {
  const { db, sealer, installed, origin, onError } = options;
  const ofInstallation: Loaded = {
    mail: installed && {
      ...watchMail(installed, onError),
      origin: installed.origin,
      address: installed.address,
      source: "INSTALLATION",
    },
    isUnreadable: false,
  };
  let last = ofInstallation;
  let loading: Promise<Loaded> | undefined;

  async function load(): Promise<Loaded> {
    const saved = await openAccountMailbox(db, sealer);
    if (saved === undefined || origin === undefined) {
      return ofInstallation;
    }
    if (saved.kind === "UNREADABLE") {
      return { ...ofInstallation, isUnreadable: true };
    }
    const { mailbox } = saved;
    return {
      mail: {
        ...watchMail(options.createMailer(senderSettings(mailbox)), onError),
        origin,
        address: mailbox.address,
        source: "SITE",
      },
      isUnreadable: false,
    };
  }

  return {
    current: async () => {
      const asked = (loading ??= load());
      try {
        const loaded = await asked;
        if (loading === asked) {
          last = loaded;
        }
        return loaded.mail;
      } catch (error) {
        // Asked again the next time: the database may only be starting.
        if (loading === asked) {
          loading = undefined;
        }
        onError(error);
        return last.mail;
      }
    },
    isInstalled: installed !== undefined,
    isUnreadable: () => last.isUnreadable,
    failingSince: () => last.mail?.failingSince(),
    changed: () => {
      loading = undefined;
    },
  };
}
