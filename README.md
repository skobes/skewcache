# Skewcache

Skewcache mixes downlevel static assets into your `dist/` so that active client
sessions from a previous deployment can still fetch lazy-loaded JavaScript or
similar subresources. See [skewcache.dev](https://skewcache.dev/) for a
conceptual overview and a pretty picture.

Install: `npm install -D skewcache`

For the default storage backend (R2), you'll also need
[`cf`](https://developers.cloudflare.com/cf/) or
[Wrangler](https://developers.cloudflare.com/workers/wrangler/install-and-update/)
installed.

## Usage

First, configure your bundler to put assets under a versioned path like
`/r.123/foo.js`:

```js
// vite.config.js
import { assetDir } from "skewcache";
import { defineConfig } from "vite";

const dir = assetDir(); // "r.123"

export default defineConfig(() => {
  return { build: { rolldownOptions: { output: {
    assetFileNames: `${dir}/[name][extname]`,
    chunkFileNames: `${dir}/[name].js`,
    entryFileNames: `${dir}/[name].js`
  } } } };
});
```

The `assetDir()` helper generates a monotonic version number using
`git rev-list --count HEAD`. (Note that a versioned path prefix means
we don't need a content hash in the filename.)

Then hook Skewcache up to your `package.json` scripts like this:

```js
{
  ...
  "scripts": {
    ...
    "predeploy": "npm run build && skewcache predeploy",
    "deploy": "cf deploy --prebuilt", // or "wrangler deploy"
    "postdeploy": "skewcache postdeploy"
  }
  ...
}
```

This shows the two primary Skewcache commands:
* `predeploy` downloads a cache of assets from prior deployments and copies them
  into `dist/`, so that the deploy sees the combined set.
* `postdeploy` uploads a new cache that includes the deployment that just
  finished.

> **Note:** Pass `--prebuilt` to `cf deploy` so that it doesn't overwrite the
> results of `skewcache predeploy` by rerunning the build.

By default the cache is stored in R2 as `skewcache/myproject`. You can plug
in your own storage backend through `skewcache.config.js` if you want to do
something different.

Deployments more than a week old are discarded, so the cache doesn't grow
unbounded. However, the most recent deployment is always preserved regardless
of age. The 1-week threshold can be configured.

The skewcache CLI looks for `r.N` asset dirs by default. It can be configured
to match any pattern. You can pass a custom format to `assetDir()` or roll your
own. Versions don't have to be ordered, so you could for example use a SHA hash
instead of a monotonic counter.

## Configuration

You can customize skewcache with `skewcache.config.js` or any of the variations
that [cosmiconfig](https://github.com/cosmiconfig/cosmiconfig) looks for.

```js
// skewcache.config.js
export default {
  name: "myproject", // defaults to name from package.json
  bucket: "skewcache", // R2 bucket for the cache
  dist: "dist", // build output directory
  tmp: ".deploytmp", // temp working directory
  maxAge: { days: 7 }, // prune entries older than this, except the newest
  assetDir: /^r\.\d+$/, // regex matching the revision directory in `dist`
  storage: cfg => ({
    description: cfg.name,
    async get(file) { ... },
    async put(file) { ... }
  })
};
```

All of these except `storage` can also be specified as command-line flags
(`skewcache --help` for details).

## Caching

You'll probably want to configure
[`_headers`](https://developers.cloudflare.com/workers/static-assets/headers/)
so that browsers will cache your versioned assets:

```
/r.:rev/*
  Cache-Control: public, max-age=31536000, immutable
```

Note that header rules don't discriminate by status code, so you may wish to
pair this with a [Response Header Transform Rule](https://developers.cloudflare.com/rules/transform/response-header-modification/) that strips `Cache-Control`
from 404 and other error responses.
