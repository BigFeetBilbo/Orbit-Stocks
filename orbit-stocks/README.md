# Orbit — umbrelOS app package

This folder is the app-store package for Orbit, recovered from the Umbrel it was
built on (`/Apps/orbit-stocks`). With `umbrel-app-store.yml` in the repo root, this
repository can be added in umbrelOS as a community app store.

## Known blocker

`docker-compose.yml` pins the image by digest:

    127.0.0.1:5000/orbit-stocks:1.0.0@sha256:c02d75c0bfdfcbb6357b58ad805e8...

That is a private registry on the Umbrel's own loopback. Installing from the app
store therefore only works if that registry is running **and** holds that exact
digest. Docker resolves `@sha256:` by digest and ignores the tag, so rebuilding
the image does not satisfy the pin — the digest in this file must be replaced.

Umbrel's store install path cannot build images; it only pulls them.

## Two ways to make this installable

1. **Local build (works today, no store entry).**
   Use `../scripts/install-orbit.sh` or:
   ```sh
   docker compose -f compose.umbrel.yaml up -d --build
   ```

2. **Publish the image and re-pin.**
   Build, tag and push to a registry the Umbrel can reach, then replace the
   `image:` line with the new reference and digest, bump `version:` in
   `umbrel-app.yml`, and commit. The store entry then installs normally.
