# syntax=docker/dockerfile:1

# Builds one app of the monorepo. APP names its folder in apps/ (README
# "Monorepo"); each Coolify app sets it as a build variable. Build from the
# repo root, so the shared packages and the lockfile are in the context.
ARG APP=react-router

# ---- Dependencies, shared by the two stages below ----
FROM node:24-alpine AS fetched

RUN corepack enable

WORKDIR /repo

# Downloads every dependency in the lockfile into the store, so this layer
# stays cached until the lockfile changes, whatever the source does.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm fetch

# ---- Production dependencies ----
# Only manifests go in, so a source change reuses this layer. Copying the
# packages is the slowest step on a host with slow disks.
FROM fetched AS production

COPY --parents apps/*/package.json packages/*/package.json ./
ARG APP
RUN pnpm --filter "@shorpin/${APP}" deploy --prod /app

# ---- Build stage ----
FROM fetched AS builder

COPY . .

ARG APP
RUN pnpm install --offline --frozen-lockfile --filter "@shorpin/${APP}..."

# Vite bakes these into the client bundle at build time
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY
# Without this the client Sentry.init() gets an undefined DSN and silently
# does nothing. The server reads VITE_SENTRY_DSN at runtime instead (see
# instrument.server.mjs), so it must also be set as a runtime variable.
ARG VITE_SENTRY_DSN
ARG VITE_GIT_HASH
ARG VITE_GIT_DATE
ARG VITE_PR_NUMBER
ARG VITE_BRANCH
# Coolify PR previews set this to `build:preview`, which runs the MSW mock
# backend inside the server so previews never touch the real Supabase project.
# Optional for previews: the e2e test project's URL and publishable key, for
# app versions that offer it at login beside the mock.
ARG BUILD_SCRIPT=build
ARG VITE_TEST_SUPABASE_URL
ARG VITE_TEST_SUPABASE_PUBLISHABLE_DEFAULT_KEY

# Coolify passes these when it builds a PR preview from Git: the commit, and
# pull/<n>/head. CI passes the VITE_* ones above instead. Keep them just
# before the build: they change with every commit and PR, and a layer after an
# ARG isn't reused once its value changes.
ARG SOURCE_COMMIT
ARG COOLIFY_BRANCH

RUN export VITE_GIT_HASH="${VITE_GIT_HASH:-${SOURCE_COMMIT:-unknown}}" \
  && pr="${COOLIFY_BRANCH#pull/}" \
  && if [ "$pr" != "$COOLIFY_BRANCH" ]; then export VITE_PR_NUMBER="${VITE_PR_NUMBER:-${pr%/head}}"; fi \
  && pnpm --filter "@shorpin/${APP}" run "$BUILD_SCRIPT"

# The app's own folder, just what its package.json `files` lists. Preview
# builds bundle msw into the server, so they need nothing more than the
# production dependencies (README "Preview behaviour").
RUN pnpm --filter "@shorpin/${APP}" exec pnpm pack --pack-destination /tmp/pack \
  && mkdir /out && tar -xzf /tmp/pack/*.tgz -C /out --strip-components=1

# ---- Runtime stage ----
FROM node:24-alpine

RUN apk add --no-cache wget

WORKDIR /app

COPY --from=production /app ./
COPY --from=builder /out ./

EXPOSE 3000

# npm rather than pnpm: the deployed package.json has no packageManager
# field, so corepack would download pnpm on every start.
CMD ["npm", "start"]
