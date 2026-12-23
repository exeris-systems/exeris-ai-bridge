import type { BridgeConfig } from "../config/env.js";
import type { BundleState } from "../data/bundle.js";
import type { BridgeServer } from "../protocol/server.js";
import { DOCS_RESOURCE_TEMPLATES, DOCS_RESOURCES, HOSTED_DOCS_RESOURCES, readDocsResource } from "./docs.js";
import { BRIEF_SCHEMA_URI, listSdkResources, readBriefSchemaResource } from "./sdk.js";
import {
  createAdrIndexSubscriptions,
  type AdrIndexSubscriptionOptions,
  type SubscriptionWatchStatus,
} from "./subscriptions.js";

export interface ResourcesOptions extends AdrIndexSubscriptionOptions {
  /** Bundle root the SDK resources read from; injectable for tests. */
  readonly bundleRoot?: string;
}

export interface ResourcesHandle {
  /** What a subscription to the registry index does right now, for bridge-health; undefined where none can be made. */
  subscriptionWatch(): SubscriptionWatchStatus | undefined;
}

/**
 * Wire the resource handlers onto `server`, which must advertise the
 * `resources` capability, with `subscribe` unless `config` is hosted. The docs
 * lists are constants, so they are identical in every mode and every
 * environment; the SDK resources are listed only when `bundle` carries them.
 * Subscription state belongs to this server and ends when it closes. A hosted
 * server holds no state between requests, so it handles no subscription and
 * its descriptions promise none.
 */
export function registerResources(
  server: BridgeServer,
  config: BridgeConfig,
  bundle: BundleState,
  options: ResourcesOptions = {},
): ResourcesHandle {
  const hosted = config.hosted === true;

  server.setRequestHandler("resources/list", () => ({
    resources: [...(hosted ? HOSTED_DOCS_RESOURCES : DOCS_RESOURCES), ...listSdkResources(bundle)],
  }));

  server.setRequestHandler("resources/templates/list", () => ({
    resourceTemplates: [...DOCS_RESOURCE_TEMPLATES],
  }));

  server.setRequestHandler("resources/read", (request) => ({
    contents:
      request.params.uri === BRIEF_SCHEMA_URI
        ? readBriefSchemaResource(bundle, options.bundleRoot)
        : readDocsResource(config.docs, request.params.uri),
  }));

  if (hosted) return { subscriptionWatch: () => undefined };

  const subscriptions = createAdrIndexSubscriptions(
    config.docs,
    (uri) => {
      server.sendResourceUpdated({ uri }).catch(() => {
        // A closed transport ends the subscription with the session.
      });
    },
    options,
  );
  const previousOnClose = server.onclose;
  server.onclose = () => {
    subscriptions.close();
    previousOnClose?.();
  };

  server.setRequestHandler("resources/subscribe", async (request) => {
    await subscriptions.subscribe(request.params.uri);
    return {};
  });

  server.setRequestHandler("resources/unsubscribe", (request) => {
    subscriptions.unsubscribe(request.params.uri);
    return {};
  });

  return { subscriptionWatch: () => subscriptions.status() };
}
