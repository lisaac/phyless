// en: loaded lazily (dynamic import in core.ts).
import type { Shape } from "../../core";
import type zh from "../zh";
import common from "./common";
import nav from "./nav";
import auth from "./auth";
import container from "./container";
import image from "./image";
import compose from "./compose";
import network from "./network";
import volume from "./volume";
import overview from "./overview";
import events from "./events";
import settings from "./settings";
import podman from "./podman";
import config from "./config";
import task from "./task";
import audit from "./audit";
import files from "./files";
import pull from "./pull";
import shared from "./shared";
// TODO(P1): add `errors` from "./errors" (Record<ErrorCode, string>).

export default {
  common,
  nav,
  auth,
  container,
  image,
  compose,
  network,
  volume,
  overview,
  events,
  settings,
  podman,
  config,
  task,
  audit,
  files,
  pull,
  shared,
} satisfies Shape<typeof zh>;
