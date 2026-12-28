import { describe, expect, it } from "vitest";

import {
  loadAgentEnv,
  loadEmailEnv,
  loadEnv,
  loadHandlingLimits,
  loadSlackTokens,
  loadWidgetEnv,
  settingsProblems,
  widgetEnvWith,
} from "./config.ts";

const validEnv = {
  OLLAMA_BASE_URL: "http://127.0.0.1:11434/api",
  OLLAMA_MODEL: "ornith:9b",
};

describe("loadEnv", () => {
  it("returns the parsed configuration when every variable is valid", () => {
    expect(
      loadEnv({
        ...validEnv,
        SERVER_HOST: "0.0.0.0",
        SERVER_PORT: "4200",
        OLLAMA_API_KEY: "key",
        LOG_LEVEL: "warn",
      }),
    ).toEqual({
      SERVER_HOST: "0.0.0.0",
      SERVER_PORT: 4200,
      LOG_LEVEL: "warn",
      chatModel: {
        provider: "ollama",
        baseUrl: validEnv.OLLAMA_BASE_URL,
        model: validEnv.OLLAMA_MODEL,
        apiKey: "key",
      },
    });
  });

  it("logs at the info level and sends no key to Ollama by default", () => {
    expect(loadEnv({ ...validEnv, OLLAMA_API_KEY: "", LOG_LEVEL: "" })).toMatchObject({
      LOG_LEVEL: "info",
      chatModel: { apiKey: undefined },
    });
  });

  it("rejects an Ollama URL without /api, which answers 404 to every call", () => {
    expect(() => loadEnv({ ...validEnv, OLLAMA_BASE_URL: "http://127.0.0.1:11434" })).toThrow(
      /Must end with \/api/,
    );
  });

  it("listens on port 4111 of this machine only by default, including with empty values", () => {
    expect(loadEnv(validEnv)).toMatchObject({ SERVER_HOST: "127.0.0.1", SERVER_PORT: 4111 });
    expect(loadEnv({ ...validEnv, SERVER_HOST: "", SERVER_PORT: "" })).toMatchObject({
      SERVER_HOST: "127.0.0.1",
      SERVER_PORT: 4111,
    });
  });

  it("rejects a base URL that is not a URL", () => {
    expect(() => loadEnv({ ...validEnv, OLLAMA_BASE_URL: "localhost" })).toThrow(/OLLAMA_BASE_URL/);
  });

  it("rejects a missing model", () => {
    expect(() => loadEnv({ OLLAMA_BASE_URL: validEnv.OLLAMA_BASE_URL })).toThrow(/OLLAMA_MODEL/);
  });

  it("runs without Ollama when a service of the OpenAI kind is chosen, with or without a key", () => {
    const openai = { MODEL_PROVIDER: "openai", OPENAI_MODEL: "gpt-test" };
    expect(loadEnv({ ...openai, OPENAI_API_KEY: "sk-test" }).chatModel).toMatchObject({
      provider: "openai",
      model: "gpt-test",
      apiKey: "sk-test",
    });
    expect(loadEnv(openai).chatModel).toMatchObject({ provider: "openai", apiKey: undefined });
    expect(() => loadEnv({ MODEL_PROVIDER: "openai" })).toThrow(/OPENAI_MODEL/);
  });
});

describe("loadAgentEnv", () => {
  const password = "a-password-of-at-least-32-characters";

  it("reaches the agent on this machine by default, with its password", () => {
    expect(loadAgentEnv({ AGENT_PASSWORD: password, AGENT_URL: "" })).toEqual({
      AGENT_URL: "http://127.0.0.1:4120",
      AGENT_PASSWORD: password,
    });
    expect(
      loadAgentEnv({ AGENT_PASSWORD: password, AGENT_URL: "http://agent:4120" }).AGENT_URL,
    ).toBe("http://agent:4120");
  });

  it("rejects a missing or short password, and a URL that is not HTTP", () => {
    expect(() => loadAgentEnv({})).toThrow(/AGENT_PASSWORD/);
    expect(() => loadAgentEnv({ AGENT_PASSWORD: "short" })).toThrow(/at least 32 characters/);
    const example = "change-me-to-a-random-value-of-32-characters";
    expect(() => loadAgentEnv({ AGENT_PASSWORD: example })).toThrow(/the one of the example/);
    expect(() => loadAgentEnv({ AGENT_PASSWORD: password, AGENT_URL: "ftp://agent" })).toThrow(
      /AGENT_URL/,
    );
  });
});

describe("loadHandlingLimits", () => {
  it("keeps the limits measured on a CPU when none is set, including with empty values", () => {
    const defaults = {
      classificationTimeoutMs: 300_000,
      agentTimeoutMs: 2_000_000,
      embeddingTimeoutMs: 60_000,
      timeZone: "Europe/Paris",
    };
    expect(loadHandlingLimits({})).toEqual(defaults);
    expect(
      loadHandlingLimits({
        CLASSIFICATION_TIMEOUT_SECONDS: "",
        AGENT_TIMEOUT_SECONDS: "",
        EMBEDDING_TIMEOUT_SECONDS: "",
      }),
    ).toEqual(defaults);
  });

  it("reads the limits measured on the machine that runs Ollama, in seconds", () => {
    expect(
      loadHandlingLimits({
        CLASSIFICATION_TIMEOUT_SECONDS: "30",
        AGENT_TIMEOUT_SECONDS: "240",
        EMBEDDING_TIMEOUT_SECONDS: "20",
        WEB_TIME_ZONE: "America/Martinique",
      }),
    ).toEqual({
      classificationTimeoutMs: 30_000,
      agentTimeoutMs: 240_000,
      embeddingTimeoutMs: 20_000,
      timeZone: "America/Martinique",
    });
  });

  it.each(["0", "-5", "1.5", "ten", "2147484"])(
    "rejects %s, which is not a whole number of seconds a timer of Node.js can wait",
    (value) => {
      expect(() => loadHandlingLimits({ AGENT_TIMEOUT_SECONDS: value })).toThrow(
        /AGENT_TIMEOUT_SECONDS/,
      );
    },
  );

  it("accepts the longest wait a timer of Node.js can hold", () => {
    expect(loadHandlingLimits({ AGENT_TIMEOUT_SECONDS: "2147483" }).agentTimeoutMs).toBe(
      2_147_483_000,
    );
  });
});

describe("loadSlackTokens", () => {
  const tokens = { SLACK_BOT_TOKEN: "xoxb-1", SLACK_APP_TOKEN: "xapp-1" };

  it("returns the two tokens when Slack is configured", () => {
    expect(loadSlackTokens(tokens)).toEqual({ botToken: "xoxb-1", appToken: "xapp-1" });
  });

  it("is undefined when Slack is not configured, including with empty values", () => {
    expect(loadSlackTokens({})).toBeUndefined();
    expect(loadSlackTokens({ SLACK_BOT_TOKEN: "", SLACK_APP_TOKEN: "" })).toBeUndefined();
  });

  it("rejects only one of the two tokens", () => {
    expect(() => loadSlackTokens({ SLACK_BOT_TOKEN: "xoxb-1" })).toThrow(/set together/);
  });

  it("rejects a token of the wrong kind, such as a user token", () => {
    expect(() => loadSlackTokens({ ...tokens, SLACK_BOT_TOKEN: "xoxp-1" })).toThrow(/xoxb-/);
  });
});

describe("loadEmailEnv", () => {
  const local = {
    EMAIL_USER: "agent",
    EMAIL_PASSWORD: "secret",
    EMAIL_ADDRESS: "agent@requests.example",
    EMAIL_IMAP_HOST: "127.0.0.1",
    EMAIL_IMAP_PORT: "3143",
    EMAIL_SMTP_HOST: "127.0.0.1",
    EMAIL_SMTP_PORT: "3025",
    EMAIL_SECURE: "false",
  };

  const trusted = (name: string) => loadEmailEnv({ ...local, EMAIL_TRUSTED_AUTHSERV_ID: name });

  it("is undefined when no mailbox is configured", () => {
    expect(loadEmailEnv({})).toBeUndefined();
    expect(loadEmailEnv({ EMAIL_IMAP_HOST: "", EMAIL_USER: "" })).toBeUndefined();
  });

  it("refuses the settings of a mailbox without its server, such as a misspelled name", () => {
    const { EMAIL_IMAP_HOST: host, ...others } = local;

    expect(() => loadEmailEnv({ ...others, EMAIL_IMAPHOST: host })).toThrow(
      /EMAIL_IMAP_HOST is missing, while EMAIL_USER, .* are set/,
    );
  });

  it("reads the mailbox settings, with TLS and no sender trust by default", () => {
    const { EMAIL_SECURE: _secure, ...withoutSecure } = local;

    for (const written of [
      withoutSecure,
      { ...withoutSecure, EMAIL_SECURE: "", EMAIL_TRUST_LOCAL_SENDERS: "" },
    ]) {
      expect(loadEmailEnv(written)).toMatchObject({
        EMAIL_IMAP_PORT: 3143,
        EMAIL_SECURE: true,
        EMAIL_TRUST_LOCAL_SENDERS: false,
      });
    }
  });

  it("trusts every sender only for a mailbox on this machine", () => {
    expect(
      loadEmailEnv({ ...local, EMAIL_TRUST_LOCAL_SENDERS: "true" })?.EMAIL_TRUST_LOCAL_SENDERS,
    ).toBe(true);
    expect(() =>
      loadEmailEnv({
        ...local,
        EMAIL_IMAP_HOST: "imap.gmail.com",
        EMAIL_TRUST_LOCAL_SENDERS: "true",
      }),
    ).toThrow(/only allowed with a mailbox on this machine/);
  });

  it("rejects an invalid address", () => {
    expect(() => loadEmailEnv({ ...local, EMAIL_ADDRESS: "agent" })).toThrow(/EMAIL_ADDRESS/);
  });

  it.each(["EMAIL_IMAP_PORT", "EMAIL_SMTP_PORT"])(
    "rejects a port that does not exist: %s",
    (name) => {
      expect(loadEmailEnv({ ...local, [name]: "65535" })).toBeDefined();
      for (const wrong of ["65536", "0"]) {
        expect(() => loadEmailEnv({ ...local, [name]: wrong })).toThrow(new RegExp(name));
      }
    },
  );

  it("reads the name of the trusted mail server, and nothing else", () => {
    expect(trusted("mx.google.com")?.EMAIL_TRUSTED_AUTHSERV_ID).toBe("mx.google.com");
    expect(trusted("")?.EMAIL_TRUSTED_AUTHSERV_ID).toBeUndefined();
    for (const wrong of ["mx.google.com; dmarc=pass", '"mx.google.com"', "mx.google.com 1"]) {
      expect(() => trusted(wrong)).toThrow(/EMAIL_TRUSTED_AUTHSERV_ID/);
    }
  });

  it("refuses to connect without TLS to a mail server on another machine", () => {
    for (const host of [
      { EMAIL_IMAP_HOST: "imap.gmail.com" },
      { EMAIL_SMTP_HOST: "smtp.gmail.com" },
    ]) {
      expect(() => loadEmailEnv({ ...local, ...host })).toThrow(
        /EMAIL_SECURE=false is only allowed with mail servers on this machine/,
      );
    }
    expect(
      loadEmailEnv({ ...local, EMAIL_IMAP_HOST: "imap.gmail.com", EMAIL_SECURE: "true" })
        ?.EMAIL_SECURE,
    ).toBe(true);
  });
});

describe("loadWidgetEnv", () => {
  const widget = {
    WIDGET_ALLOWED_ORIGINS: "https://portal.example.com, http://localhost:4114",
    ATTACHMENTS_DIR: "/var/lib/request-agent/attachments",
  };

  it("is undefined when no origin is set, so the server runs without the widget", () => {
    expect(loadWidgetEnv({})).toBeUndefined();
    expect(loadWidgetEnv({ WIDGET_ALLOWED_ORIGINS: "" })).toBeUndefined();
  });

  it("refuses the secrets of the applications without their origins", () => {
    expect(() => loadWidgetEnv({ WIDGET_IDENTITY_SECRETS: "PORTAL=secret" })).toThrow(
      /WIDGET_ALLOWED_ORIGINS is missing, while WIDGET_IDENTITY_SECRETS is set/,
    );
  });

  it("reads the origins, and no secret when none is set", () => {
    const unset = { WIDGET_IDENTITY_SECRETS: "", WIDGET_TRUST_PROXY: "" };
    expect(loadWidgetEnv({ ...widget, ...unset })).toEqual({
      WIDGET_ALLOWED_ORIGINS: ["https://portal.example.com", "http://localhost:4114"],
      WIDGET_IDENTITY_SECRETS: new Map(),
      ATTACHMENTS_DIR: "/var/lib/request-agent/attachments",
      WIDGET_HOST: "127.0.0.1",
      WIDGET_PORT: 4113,
      WIDGET_TRUST_PROXY: false,
      WIDGET_ATTACHMENTS_QUOTA_MB: 2048,
    });
    expect(loadWidgetEnv(widget)?.WIDGET_IDENTITY_SECRETS).toEqual(new Map());
  });

  it("reads the quota of the attached files, in megabytes", () => {
    expect(
      loadWidgetEnv({ ...widget, WIDGET_ATTACHMENTS_QUOTA_MB: "500" })?.WIDGET_ATTACHMENTS_QUOTA_MB,
    ).toBe(500);
    expect(
      loadWidgetEnv({ ...widget, WIDGET_ATTACHMENTS_QUOTA_MB: "" })?.WIDGET_ATTACHMENTS_QUOTA_MB,
    ).toBe(2048);
    expect(() => loadWidgetEnv({ ...widget, WIDGET_ATTACHMENTS_QUOTA_MB: "0" })).toThrow(
      /WIDGET_ATTACHMENTS_QUOTA_MB/,
    );
  });

  it("listens on this machine only, on its own port, unless told otherwise", () => {
    const set = loadWidgetEnv({ ...widget, WIDGET_HOST: "0.0.0.0", WIDGET_PORT: "8080" });
    expect([set?.WIDGET_HOST, set?.WIDGET_PORT]).toEqual(["0.0.0.0", 8080]);
    const empty = loadWidgetEnv({ ...widget, WIDGET_HOST: "", WIDGET_PORT: "" });
    expect([empty?.WIDGET_HOST, empty?.WIDGET_PORT]).toEqual(["127.0.0.1", 4113]);
    expect(() => loadWidgetEnv({ ...widget, WIDGET_PORT: "70000" })).toThrow(/WIDGET_PORT/);
  });

  it("trusts a reverse proxy only when asked", () => {
    expect(loadWidgetEnv({ ...widget, WIDGET_TRUST_PROXY: "true" })?.WIDGET_TRUST_PROXY).toBe(true);
    expect(() => loadWidgetEnv({ ...widget, WIDGET_TRUST_PROXY: "maybe" })).toThrow(
      /WIDGET_TRUST_PROXY/,
    );
  });

  it("reads one secret per project", () => {
    const portal = "p".repeat(32);
    const shop = "s".repeat(40);

    expect(
      loadWidgetEnv({ ...widget, WIDGET_IDENTITY_SECRETS: ` portal=${portal} , SHOP=${shop}` })
        ?.WIDGET_IDENTITY_SECRETS,
    ).toEqual(
      new Map([
        ["PORTAL", portal],
        ["SHOP", shop],
      ]),
    );
  });

  it("refuses a secret without project, a short secret or a project given twice", () => {
    const secret = "x".repeat(32);
    for (const value of [secret, "PORTAL=short", `PORTAL=${secret},portal=${secret}`]) {
      expect(() => loadWidgetEnv({ ...widget, WIDGET_IDENTITY_SECRETS: value })).toThrow(
        /WIDGET_IDENTITY_SECRETS/,
      );
    }
  });

  it.each(["portal.example.com", "https://portal.example.com,", "https://portal.example.com/"])(
    "names the setting of an origin that is not one: %s",
    (origins) => {
      expect(() => loadWidgetEnv({ ...widget, WIDGET_ALLOWED_ORIGINS: origins })).toThrow(
        /WIDGET_ALLOWED_ORIGINS/,
      );
    },
  );

  it("refuses an origin with a path or a relative folder", () => {
    expect(() =>
      loadWidgetEnv({ ...widget, WIDGET_ALLOWED_ORIGINS: "https://portal.example.com/app" }),
    ).toThrow(/WIDGET_ALLOWED_ORIGINS/);
    expect(() => loadWidgetEnv({ ...widget, ATTACHMENTS_DIR: "attachments" })).toThrow(
      /ATTACHMENTS_DIR/,
    );
  });
});

describe("settingsProblems", () => {
  const complete = {
    ...validEnv,
    AGENT_PASSWORD: "p".repeat(32),
    SERVER_DATABASE_URL: "postgresql://request_agent_server:secret@postgres:5432/request_agent",
  };

  it("finds nothing wrong without the channels, which are optional", () => {
    expect(settingsProblems(complete)).toEqual([]);
  });

  it("checks how the widget runs even without a site, which the web interface can add later", () => {
    const problems = settingsProblems({ ...complete, WIDGET_ATTACHMENTS_QUOTA_MB: "beaucoup" });

    expect(problems.join("\n")).toContain("WIDGET_ATTACHMENTS_QUOTA_MB");
  });

  it("tells every mistake at once, those of the channels included, each one once", () => {
    const problems = settingsProblems({
      ...complete,
      OLLAMA_MODEL: "",
      SLACK_BOT_TOKEN: "xoxb-1",
      EMAIL_IMAP_HOST: "imap.example.com",
      WIDGET_ALLOWED_ORIGINS: "https://portal.example.com",
    }).join("\n");

    for (const name of ["SLACK_APP_TOKEN", "EMAIL_USER", "ATTACHMENTS_DIR"]) {
      expect(problems).toContain(name);
    }
    expect(problems.split("at OLLAMA_MODEL")).toHaveLength(2);
  });
});

describe("widgetEnvWith", () => {
  const installed = {
    WIDGET_ALLOWED_ORIGINS: "https://portal.example.com",
    WIDGET_IDENTITY_SECRETS: `PORTAL=${"p".repeat(32)}`,
    ATTACHMENTS_DIR: "/data/attachments",
  };
  const site = "https://shop.example.com";
  const none = { origins: [], keys: new Map<string, string>(), replaced: [] };

  it("adds the sites of the web interface to those of the installation", () => {
    const keys = new Map([["SHOP", "k".repeat(64)]]);

    const env = widgetEnvWith(
      { ...none, origins: [site, "https://portal.example.com"], keys },
      installed,
    );

    expect(env?.WIDGET_ALLOWED_ORIGINS).toEqual(["https://portal.example.com", site]);
    expect(env?.WIDGET_IDENTITY_SECRETS).toEqual(new Map([["PORTAL", "p".repeat(32)], ...keys]));
  });

  it("runs with the sites of the web interface alone, and is off without any", () => {
    const { ATTACHMENTS_DIR } = installed;

    expect(widgetEnvWith({ ...none, origins: [site] }, { ATTACHMENTS_DIR })).toMatchObject({
      WIDGET_ALLOWED_ORIGINS: [site],
      ATTACHMENTS_DIR,
      WIDGET_PORT: 4113,
    });
    expect(widgetEnvWith(none, { ATTACHMENTS_DIR })).toBeUndefined();
    expect(() => widgetEnvWith({ ...none, origins: [site] }, {})).toThrow(/ATTACHMENTS_DIR/);
  });

  it("never counts a key of the installation again once it was replaced", () => {
    const env = widgetEnvWith({ ...none, replaced: ["PORTAL"] }, installed);

    expect(env?.WIDGET_IDENTITY_SECRETS).toEqual(new Map());
  });
});
