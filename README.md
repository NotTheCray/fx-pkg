# fx-pkg

Install and update FiveM and RedM servers with one command, on Windows and Linux.

![fx-pkg installing a RedM server](assets/demo.svg)

```sh
npx fx-pkg
```

You need [Node.js](https://nodejs.org) 20.12 or newer, or [Bun](https://bun.sh) with `bunx fx-pkg`. On Linux you also need `tar` with xz support (`xz-utils`).

## Install a server

```sh
npx fx-pkg install          # asks for FiveM or RedM
npx fx-pkg install redm
```

fx-pkg asks for a folder and a build, downloads the build from Cfx.re, and writes a start script that already tells txAdmin which game you run. It can also

- open the ports in the Windows Firewall (Windows asks for permission just for that step),
- start the server when the machine boots, as a systemd service (Linux),
- start the server right away, so you can finish the setup in txAdmin.

## Update a server

```sh
npx fx-pkg update
```

This also works for servers you set up by hand. fx-pkg shows your build, how many builds you are behind, and which builds are reported broken. Then it

1. downloads and unpacks the new build while your server keeps running,
2. stops the server cleanly, so txAdmin can shut everything down,
3. swaps the build and keeps the old one as `artifacts.backup-<build>`,
4. starts the server again and checks that it opens its ports.

If the new build does not start, your old one comes back on its own. If something else goes wrong halfway, even a power cut, run `npx fx-pkg update` again and it offers to undo the update.

## Go back to the previous build

```sh
npx fx-pkg rollback
```

For when a new build starts fine but causes trouble later. fx-pkg takes the old build from your backup, swaps it like in an update and checks that your server starts. If it does not, the current build comes back. `txData`, resources and configs stay as they are now.

A newer txAdmin sometimes converts its data so that an older one cannot read it. fx-pkg then asks if it may use the copy from before the update. Bans, warnings and settings since then would be missing, but the newer files stay next to them.

The build you leave becomes the backup, so running it again brings you back to it.

## Your files and your server

### What happens to my files?

`txData`, resources, configs and anything else you put into the artifacts folder moves to the new build. Files that belong to the build itself, like `run.sh`, are replaced. If you changed one of those, your version is in the backup.

The newest backup always stays. Older ones are deleted, but only if they contain nothing except the original build. The backup of a build that fx-pkg did not install is never deleted.

### When do I have to stop the server myself?

If it runs in screen, tmux, pm2, a container or as a Windows service, or if several servers share one artifacts folder. fx-pkg tells you when to stop and start it. It never kills a server without asking.

## Good to know

- If you keep every build in its own folder with a link like `current` to the active one, fx-pkg puts the new build next to the others and only changes the link.
- You can run it as root for a server that belongs to another user. The new files then belong to that user too.
- FiveM and RedM use the same server files. The game is set in the txAdmin setup and in `server.cfg`.
- FiveM for GTAV Enhanced uses different server files and is not supported yet.
- On Linux the server folder cannot have spaces in its path, because the start script from Cfx.re does not work with them.
- fx-pkg keeps its own files in a `.fx-pkg` folder next to your artifacts.

## Thanks

The list of broken builds comes from the [JG Scripts artifacts database](https://artifacts.jgscripts.com). If you want updates without any questions, for example in a cron job, have a look at [fxup](https://github.com/ardazgn/fxup).

fx-pkg is not affiliated with Cfx.re, Rockstar Games or Take-Two Interactive.

## License

[MIT](LICENSE)
