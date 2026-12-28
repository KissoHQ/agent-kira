import {
  accountMailboxInput,
  addChannelLink,
  addWidgetSite,
  type ChannelAccounts,
  channelLinkInput,
  type Database,
  emailAccountInput,
  forgetAccountMailbox,
  listChannelLinks,
  listChannelStates,
  listProjectRows,
  listSavedChannels,
  listWidgetSites,
  mailPorts,
  removeChannelLink,
  removeWidgetSite,
  renewMailboxPassword,
  renewWidgetKey,
  saveAccountMailbox,
  saveChannelAccount,
  type Sealer,
  slackAppLink,
  slackKeysInput,
  type ToldState,
  unplugChannel,
  widgetSiteInput,
} from "@request-agent/core";
import type { Context, Hono } from "hono";
import { z } from "zod";

import type { AccountChecks, MailboxProblem, SlackProblem } from "./account-checks.ts";
import { type AccountMailChoice, senderSettings } from "./account-mail.ts";
import {
  back,
  failure,
  feedbackOf,
  formOf,
  id,
  type Notice,
  type Status,
  statusOf,
} from "./admin-forms.ts";
import type { WebEnv as AdminEnv } from "./app.ts";
import { channelStatus } from "./channel-status.ts";
import type { Feedback } from "./views/admin.ts";
import { channelsPage } from "./views/channels.ts";
import type { Fragment, ViewContext } from "./views/layout.ts";
import { emailPage, type MailboxFields, type Provider, sendingPage } from "./views/mailboxes.ts";
import { slackPage } from "./views/slack.ts";
import { type WidgetPage, widgetPage } from "./views/widget-sites.ts";

// The pages where an administrator plugs in Slack, the mailbox and the widget, and gives the mailbox that
// writes to the team. Each change that gives an access asks their own password again, and each key is
// tried before it is saved. The keys are never shown again, nor logged.

export interface ChannelsDependencies {
  db: Database;
  view: (c: Context<AdminEnv>) => ViewContext;
  render: (
    c: Context<AdminEnv>,
    fragment: Fragment,
    status: Status,
  ) => Response | Promise<Response>;
  accountMail: AccountMailChoice;
  accountChecks: AccountChecks;
  sealer?: Sealer;
  linkOrigin?: string;
  widgetOrigin?: string;
  checkOwnPassword: (
    c: Context<AdminEnv>,
    given: string | string[] | undefined,
  ) => Promise<"WRONG_PASSWORD" | "TOO_MANY" | "BUSY" | undefined>;
  record: (c: Context<AdminEnv>, action: string) => void;
  done: (c: Context<AdminEnv>, path: string, notice: Notice, action?: string) => Response;
}

const channelsPath = "/admin/channels";

const slackProblems: Record<SlackProblem, string> = {
  KEY_REFUSED:
    "Slack refuse la première clé. Copiez de nouveau la clé « Bot User OAuth Token », en entier.",
  SECOND_KEY_REFUSED:
    "Slack refuse la deuxième clé. Vérifiez qu'elle a bien le droit connections:write, ou créez-en une autre.",
  OTHER_APP:
    "Ces deux clés viennent de deux applications Slack différentes. Prenez les deux dans la même application.",
  UNREACHABLE: "Slack ne répond pas en ce moment. Réessayez dans quelques minutes.",
};

const refusedByGoogle =
  "Google refuse cette adresse ou ce mot de passe. Il faut le mot de passe d'application de 16 lettres, créé sur ce même compte Google.";
const ifItLasts =
  "Réessayez dans quelques minutes. Si cela dure, demandez à la personne qui gère le serveur de KIRA de vérifier que ce port n'est pas bloqué, puis de lire les journaux.";
const mailboxProblems: Record<MailboxProblem, Record<Provider, string>> = {
  MAILBOX_REFUSED: {
    GMAIL: refusedByGoogle,
    OTHER: "La boîte refuse cette adresse ou ce mot de passe.",
  },
  MAILBOX_UNREACHABLE: {
    GMAIL: `KIRA n'arrive pas à lire la boîte : Google ne répond pas comme prévu sur le port ${mailPorts.imap}. ${ifItLasts}`,
    OTHER: `Le serveur qui reçoit ne répond pas comme prévu. Vérifiez son nom : KIRA s'y connecte par le port ${mailPorts.imap}, avec un certificat valide. ${ifItLasts}`,
  },
  SENDING_REFUSED: {
    GMAIL: refusedByGoogle,
    OTHER: "Le serveur qui envoie refuse cette adresse ou ce mot de passe.",
  },
  SENDING_UNREACHABLE: {
    GMAIL: `KIRA n'arrive pas à envoyer d'e-mail : Google ne répond pas comme prévu sur le port ${mailPorts.smtp}. ${ifItLasts}`,
    OTHER: `Le serveur qui envoie ne répond pas comme prévu. Vérifiez son nom : KIRA s'y connecte par le port ${mailPorts.smtp}, avec un certificat valide. ${ifItLasts}`,
  },
};

const unreadWaiting = (unread: number) =>
  `La boîte marche, mais elle contient ${unread === 1 ? "1 e-mail non lu : KIRA y répondrait" : `${unread} e-mails non lus : KIRA répondrait à tous`} dès maintenant. Marquez-les comme lus dans la boîte, ou cochez « Répondre aussi aux e-mails non lus », puis recommencez.`;

const providerQuery = z.enum(["GMAIL", "OTHER"]).catch("GMAIL");
const text = z.string().max(500).optional().catch(undefined);
const typedMailbox = z.object({
  provider: providerQuery,
  address: text,
  imapHost: text,
  smtpHost: text,
});

// The widget takes its new sites while it runs: only the first one makes it start.
const widgetStatus = (states: ToldState[], siteCount: number) =>
  channelStatus(
    states.find((state) => state.channel === "WIDGET"),
    ({ state }) => state === "OFF" && siteCount > 0,
  );

export function registerChannels(app: Hono<AdminEnv>, deps: ChannelsDependencies): void {
  const { db, view, render, sealer, accountMail, accountChecks, record, done } = deps;
  const canSave = sealer !== undefined;
  const appLink = slackAppLink();

  // Slack and the mailbox: the server tells which saved settings it runs with.
  async function accountStates() {
    const [saved, states] = await Promise.all([listSavedChannels(db), listChannelStates(db)]);
    const of = (channel: "SLACK" | "EMAIL") => {
      const row = saved.find((item) => item.channel === channel);
      const isWaiting = ({ settingsAt }: ToldState) =>
        settingsAt?.getTime() !== row?.updatedAt.getTime();
      const state = states.find((item) => item.channel === channel);
      return {
        status: channelStatus(state, isWaiting),
        email: row?.email,
        savedAt: row?.updatedAt,
      };
    };
    return { slack: of("SLACK"), email: of("EMAIL"), states };
  }

  // The overview, and the channels reserved for a project.
  const showChannels = async (c: Context<AdminEnv>, feedback: Feedback, status: Status) => {
    const [links, projects, { slack, email, states }, sites, mail] = await Promise.all([
      listChannelLinks(db),
      listProjectRows(db),
      accountStates(),
      listWidgetSites(db),
      accountMail.current(),
    ]);
    const statuses = {
      SLACK: slack.status,
      EMAIL: email.status,
      WIDGET: widgetStatus(states, sites.length),
    };
    const sending = {
      mail,
      isUnreadable: accountMail.isUnreadable(),
      failingSince: accountMail.failingSince(),
    };
    return render(c, channelsPage(view(c), statuses, sending, links, projects, feedback), status);
  };
  app.get(channelsPath, (c) => showChannels(c, feedbackOf(c), 200));
  app.post(channelsPath, async (c) => {
    const input = channelLinkInput.safeParse(await formOf(c));
    if (!input.success) {
      return showChannels(c, failure("INVALID"), 400);
    }
    const added = await addChannelLink(db, input.data);
    return added.ok
      ? done(
          c,
          channelsPath,
          "added",
          `linked ${input.data.channel} ${JSON.stringify(input.data.externalId)} to the project ${input.data.projectId}`,
        )
      : showChannels(c, failure(added.error), 409);
  });
  app.post("/admin/channels/:id/remove", async (c) => {
    const target = id.safeParse(c.req.param("id"));
    if (!target.success) {
      return showChannels(c, failure("INVALID"), 400);
    }
    const removed = await removeChannelLink(db, target.data);
    return removed.ok
      ? done(c, channelsPath, "removed", `removed the channel link ${target.data}`)
      : showChannels(c, failure(removed.error), 404);
  });

  // Slack.
  const slackPath = `${channelsPath}/slack`;
  const showSlack = async (c: Context<AdminEnv>, feedback: Feedback, status: Status) => {
    const { slack } = await accountStates();
    return render(
      c,
      slackPage(view(c), { status: slack.status, appLink, canSave }, feedback),
      status,
    );
  };
  app.get(slackPath, (c) => showSlack(c, {}, 200));
  app.post(slackPath, async (c) => {
    const form = await formOf(c);
    const keys = slackKeysInput.safeParse(form);
    if (!keys.success) {
      return showSlack(c, failure("INVALID_SLACK"), 400);
    }
    const refused = await deps.checkOwnPassword(c, form.confirm);
    if (refused !== undefined) {
      return showSlack(c, failure(refused), statusOf(refused));
    }
    if (sealer === undefined) {
      return showSlack(c, failure("NO_SECRET"), 409);
    }
    const checked = await accountChecks.slack(keys.data);
    if (!checked.ok) {
      record(c, `gave keys of Slack that were not saved: ${checked.error}`);
      return showSlack(c, { error: slackProblems[checked.error] }, 409);
    }
    await saveChannelAccount(db, sealer, "SLACK", { options: {}, keys: keys.data });
    return done(c, channelsPath, "slack", "saved the keys of Slack");
  });

  // The mailbox that clients write to.
  const emailPath = `${channelsPath}/email`;
  const showEmail = async (
    c: Context<AdminEnv>,
    feedback: Feedback,
    status: Status,
    typed: MailboxFields & { provider: Provider },
    isChoosing = true,
  ) => {
    const { email } = await accountStates();
    return render(
      c,
      emailPage(
        view(c),
        {
          status: email.status,
          saved: email.email,
          savedAt: email.savedAt,
          provider: typed.provider,
          fields: typed,
          canSave,
          // The settings of the installation can only be replaced as a whole.
          isChoosing: isChoosing || (email.email === undefined && email.status.kind === "PROBLEM"),
        },
        feedback,
      ),
      status,
    );
  };
  // Tries the account, then saves it. Undefined when it is saved.
  async function plugMailbox(
    c: Context<AdminEnv>,
    account: ChannelAccounts["EMAIL"],
    isUnreadAccepted: boolean,
    // When the mailbox was saved, to give it a new password. Undefined for a whole account.
    savedAt?: Date,
  ): Promise<{ feedback: Feedback; status: Status } | undefined> {
    if (sealer === undefined) {
      return { feedback: failure("NO_SECRET"), status: 409 };
    }
    const { address, provider } = account.options;
    const checked = await accountChecks.mailbox(account);
    if (!checked.ok) {
      record(c, `gave the mailbox ${JSON.stringify(address)}, not saved: ${checked.error}`);
      return {
        feedback: { error: mailboxProblems[checked.error][provider] },
        status: 409,
      };
    }
    // Everything unread would be answered at once, old emails included.
    if (checked.value.unread > 0 && !isUnreadAccepted) {
      return { feedback: { error: unreadWaiting(checked.value.unread) }, status: 409 };
    }
    if (savedAt === undefined) {
      // The mailbox of the installation, given again with a new password, goes on from where it was.
      const { label } = (await accountStates()).email.status;
      await saveChannelAccount(db, sealer, "EMAIL", account, {
        isAnotherAccount: label?.toLowerCase() !== address.toLowerCase(),
      });
    } else if (!(await renewMailboxPassword(db, sealer, account, savedAt))) {
      return { feedback: failure("CHANGED_MEANWHILE"), status: 409 };
    }
    record(c, `saved the mailbox ${JSON.stringify(address)}`);
    return undefined;
  }
  app.get(emailPath, (c) => {
    const provider = c.req.query("provider");
    const typed = { provider: providerQuery.parse(provider) };
    return showEmail(c, {}, 200, typed, provider !== undefined);
  });
  app.post(emailPath, async (c) => {
    const form = await formOf(c);
    const typed = typedMailbox.parse(form);
    const account = emailAccountInput.safeParse(form);
    if (!account.success) {
      return showEmail(c, failure("INVALID_MAILBOX"), 400, typed);
    }
    const refused = await deps.checkOwnPassword(c, form.confirm);
    if (refused !== undefined) {
      return showEmail(c, failure(refused), statusOf(refused), typed);
    }
    const problem = await plugMailbox(c, account.data, form.answerUnread === "true");
    return problem === undefined
      ? done(c, channelsPath, "email")
      : showEmail(c, problem.feedback, problem.status, typed);
  });
  // A new password for the same mailbox: what arrived meanwhile is waited for, and answered.
  app.post(`${emailPath}/password`, async (c) => {
    const form = await formOf(c);
    const { email: saved, savedAt } = (await accountStates()).email;
    const typed = { provider: saved?.provider ?? "GMAIL" };
    const account = emailAccountInput.safeParse({ ...saved, password: form.password });
    if (!account.success) {
      return showEmail(c, failure("INVALID_MAILBOX"), 400, typed, false);
    }
    const refused = await deps.checkOwnPassword(c, form.confirm);
    if (refused !== undefined) {
      return showEmail(c, failure(refused), statusOf(refused), typed, false);
    }
    // Typed for the mailbox that the page showed: it must not be sent to the server of another one.
    if (form.savedAt !== savedAt?.toISOString()) {
      return showEmail(c, failure("CHANGED_MEANWHILE"), 409, typed, false);
    }
    const problem = await plugMailbox(c, account.data, true, savedAt);
    return problem === undefined
      ? done(c, channelsPath, "email")
      : showEmail(c, problem.feedback, problem.status, typed, false);
  });

  // Unplugging takes effect whatever the installation says, until new keys are given: without the secret,
  // none could be, and nobody could plug the channel in again from here.
  for (const [channel, path, show] of [
    ["SLACK", slackPath, showSlack],
    [
      "EMAIL",
      emailPath,
      (c: Context<AdminEnv>, feedback: Feedback, status: Status) =>
        showEmail(c, feedback, status, { provider: "GMAIL" }, false),
    ],
  ] as const) {
    app.post(`${path}/unplug`, async (c) => {
      const refused = await deps.checkOwnPassword(c, (await formOf(c)).confirm);
      if (refused !== undefined) {
        return show(c, failure(refused), statusOf(refused));
      }
      if (!canSave) {
        return show(c, failure("NO_SECRET"), 409);
      }
      await unplugChannel(db, channel);
      return done(c, channelsPath, "unplugged", `unplugged ${channel}`);
    });
  }

  // The mailbox that sends the links to the team.
  const sendingPath = `${channelsPath}/sending`;
  const showSending = async (
    c: Context<AdminEnv>,
    feedback: Feedback,
    status: Status,
    typed: MailboxFields & { provider: Provider },
  ) =>
    render(
      c,
      sendingPage(
        view(c),
        {
          mail: await accountMail.current(),
          isUnreadable: accountMail.isUnreadable(),
          failingSince: accountMail.failingSince(),
          isInstalled: accountMail.isInstalled,
          provider: typed.provider,
          fields: typed,
          canSave,
          hasOrigin: deps.linkOrigin !== undefined,
        },
        feedback,
      ),
      status,
    );
  app.get(sendingPath, (c) =>
    showSending(c, {}, 200, { provider: providerQuery.parse(c.req.query("provider")) }),
  );
  app.post(sendingPath, async (c) => {
    const form = await formOf(c);
    const typed = typedMailbox.parse(form);
    const mailbox = accountMailboxInput.safeParse(form);
    if (!mailbox.success || deps.linkOrigin === undefined) {
      return showSending(c, failure("INVALID_MAILBOX"), 400, typed);
    }
    const refused = await deps.checkOwnPassword(c, form.confirm);
    if (refused !== undefined) {
      return showSending(c, failure(refused), statusOf(refused), typed);
    }
    if (sealer === undefined) {
      return showSending(c, failure("NO_SECRET"), 409, typed);
    }
    const address = JSON.stringify(mailbox.data.address);
    const checked = await accountChecks.sender(senderSettings(mailbox.data));
    if (!checked.ok) {
      record(c, `gave the sending mailbox ${address}, not saved: ${checked.error}`);
      return showSending(c, { error: mailboxProblems[checked.error][typed.provider] }, 409, typed);
    }
    await saveAccountMailbox(db, sealer, mailbox.data);
    accountMail.changed();
    return done(c, channelsPath, "sending", `saved the sending mailbox ${address}`);
  });
  app.post(`${sendingPath}/forget`, async (c) => {
    const refused = await deps.checkOwnPassword(c, (await formOf(c)).confirm);
    if (refused !== undefined) {
      return showSending(c, failure(refused), statusOf(refused), { provider: "GMAIL" });
    }
    await forgetAccountMailbox(db);
    accountMail.changed();
    return done(c, channelsPath, "forgotten", "removed the sending mailbox given here");
  });

  // The sites with the widget.
  const widgetPath = `${channelsPath}/widget`;
  const showWidget = async (
    c: Context<AdminEnv>,
    feedback: Feedback,
    status: Status,
    given: Pick<WidgetPage, "newKey" | "typed"> & { siteId?: string } = {},
  ) => {
    const [sites, projects, states] = await Promise.all([
      listWidgetSites(db),
      listProjectRows(db),
      listChannelStates(db),
    ]);
    const { siteId, newKey, typed } = given;
    return render(
      c,
      widgetPage(
        view(c),
        {
          status: widgetStatus(states, sites.length),
          sites,
          shown: sites.find((site) => site.id === siteId),
          projects,
          origin: deps.widgetOrigin,
          canSave,
          newKey,
          typed,
        },
        feedback,
      ),
      status,
    );
  };
  app.get(widgetPath, (c) => showWidget(c, feedbackOf(c), 200, { siteId: c.req.query("site") }));
  app.post(`${widgetPath}/sites`, async (c) => {
    const form = await formOf(c);
    const typed = z.object({ origin: text, projectId: text }).parse(form);
    const site = widgetSiteInput.safeParse(form);
    if (!site.success) {
      return showWidget(c, failure("INVALID_SITE"), 400, { typed });
    }
    const refused = await deps.checkOwnPassword(c, form.confirm);
    if (refused !== undefined) {
      return showWidget(c, failure(refused), statusOf(refused), { typed });
    }
    const added = await addWidgetSite(db, site.data);
    if (!added.ok) {
      const code = added.error === "ALREADY_LINKED" ? "SITE_TAKEN" : added.error;
      return showWidget(c, failure(code), 409, { typed });
    }
    record(c, `let the site ${JSON.stringify(site.data.origin)} show the widget`);
    return c.redirect(`${widgetPath}?site=${added.value}&done=site`, 303);
  });
  // Takes an access away and gives none, so it asks no password.
  app.post(`${widgetPath}/sites/:id/remove`, async (c) => {
    const target = id.safeParse(c.req.param("id"));
    const removed = target.success ? await removeWidgetSite(db, target.data) : undefined;
    if (removed?.ok !== true) {
      return showWidget(c, failure("NOT_FOUND"), 404);
    }
    const { origin, isKeyCancelled } = removed.value;
    record(
      c,
      `removed the site ${JSON.stringify(origin)} from the widget${isKeyCancelled ? ", and the key of its project" : ""}`,
    );
    return back(c, widgetPath, isKeyCancelled ? "lastSiteRemoved" : "siteRemoved");
  });
  app.post(`${widgetPath}/key`, async (c) => {
    const form = await formOf(c);
    const site = (await listWidgetSites(db)).find((row) => row.id === form.site);
    if (site === undefined) {
      return showWidget(c, failure("NOT_FOUND"), 404);
    }
    const siteId = site.id;
    const refused = await deps.checkOwnPassword(c, form.confirm);
    if (refused !== undefined) {
      return showWidget(c, failure(refused), statusOf(refused), { siteId });
    }
    if (sealer === undefined) {
      return showWidget(c, failure("NO_SECRET"), 409, { siteId });
    }
    const renewed = await renewWidgetKey(db, sealer, site.projectId);
    if (!renewed.ok) {
      return showWidget(c, failure(renewed.error), 409, { siteId });
    }
    record(c, `created a key of the widget for the project ${site.projectKey}`);
    // Shown in this answer alone: the key is kept nowhere it could be read from again.
    return showWidget(c, {}, 200, { siteId, newKey: renewed.value.key });
  });
}
