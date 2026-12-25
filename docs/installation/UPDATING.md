# Updating OpenGEO

Update from [cooleryu/opengeo](https://github.com/cooleryu/opengeo). The public branch is `main`; development branches can contain unfinished work.

## Before updating

From your existing OpenGEO checkout, check the repository and branch:

```sh
git remote -v
git branch --show-current
git status --short
```

- Confirm that `origin` points to `cooleryu/opengeo` and that you are updating the intended branch. If the working tree has uncommitted changes, stop here and preserve or finish that work before updating. Do not use `reset --hard` or `clean` to make an update proceed.
- Keep your existing `data/`, `.env`, and `.env.local`. Do not copy the example environment file over an existing configuration. If you use `DATA_DIR` or `GEO_LOCAL_PROJECTS_DIR`, retain those paths and their contents too.
- Stop the application before backing up its local data, then keep a copy of that data and your configuration outside the checkout.

## Update the source

If you are already on `main` with a clean working tree:

```sh
git pull --ff-only origin main
```

For a development branch, pull its configured tracking branch with `git pull --ff-only` instead. Do not switch branches or merge `main` just to update. If Git reports divergence or a missing tracking branch, resolve that branch choice before continuing.

Review any configuration changes in [.env.example](../../.env.example) and add only the settings you need to your existing local environment file. Then use the section that matches your deployment.

## Running from source

Use Node.js 24, as described in the [README](../../README.md). Install the dependencies for the updated source:

```sh
npm install
```

For development, restart with:

```sh
npm run dev
```

For an existing production deployment, stop its previous process, rebuild, and restart using the same environment and data paths. To run on the local OpenGEO port:

```sh
npm run build
npm run start -- --hostname 127.0.0.1 --port 4327
```

Open [127.0.0.1:4327](http://127.0.0.1:4327) (not `localhost`, which the local API rejects) and check that your existing projects and saved records are present. If a process manager runs the application, restart it with its existing configuration instead of starting a second instance.
