# Game Channels

> **In development. Not ready to use.** This branch is a rewrite, and the features below describe what it is being built to do. The older Python version is on the [`master` branch](https://github.com/gregzaal/Game-Channels/tree/master).

Game Channels is a Discord bot that gives each game its own text channel, visible only to the people who play it.

## What it does

- Creates a channel when enough people in your server play a game. The default is 4 different people within 7 days. You can also have it ask first, or only create channels by hand.
- Adds people to a game's channel when it sees them playing. Anyone can leave, and stays out until they rejoin.
- Keeps a `#pick-your-games` channel where members can join games themselves.
- Lets you see what would be created before you switch it on, and use categories and channels you already have.
- Sorts the channels once a day, with the most active games first. Channels you drag stay where you put them.
- Handles Discord's limits for you. It opens another category when one is full, archives quiet channels, and uses private threads once a server is nearly out of channels.
- Never deletes people's messages unless an admin asks it to.

It only sees games that Discord shows as someone's activity. Members who hide their activity can use `/join`.

## Commands

| Command | What it does | For |
|---|---|---|
| `/games` | See and change your games | Everyone |
| `/join` | Join a game's channel | Everyone |
| `/leave` | Leave a game's channel | Everyone |
| `/dont-track-me` | Stop the bot from recording what you play and adding you to channels, and delete what it recorded. You can undo it in `/games`. | Everyone |
| `/setup` | Set up Game Channels, or change how it works, including the message at the top of each channel | Manage Server |
| `/welcome-message` | Turn the welcome message on or off, or change it. It is posted in the game's channel and is off by default. | Manage Server |
| `/managegame` | Edit, merge, archive or delete a game. | Manage Channels |
| `/addgame` | Ask the admins for a channel for a game, up to 3 times a day. Admins get the channel at once, however few people play it, and can use an existing one. It asks before it does that, because only the game's players will see it afterwards. | Everyone |
| `/ping` | Check that the bot is responding | Everyone |
| `/invite` | Add Game Channels to another server | Everyone |

The last column is who may use each command by default. You can change who may use a command in your server's Integrations settings.

For `/addgame`, an admin is someone with Manage Channels, or with access to `/setup` or `/managegame` through Integrations. Allowing `/addgame` for a role only lets it ask.

Requests are limited to 3 per person in 24 hours and 10 open ones per server. After "Not now", nobody can ask for that game for a day, and those who asked wait 7 days, doubling each time. To turn requests off, or limit them to a role, restrict `/addgame` in Integrations.

## Channel order

You choose the order in `/setup`, under **Channel order**:

| Order | What comes first |
|---|---|
| Most active | Games with the most people playing this week and writing in the channel in the last 28 days. This is the default. |
| Most played | Games with the most people playing this week |
| A to Z | By the name of the game |
| By hand | The bot never sorts. New channels go last. |

- A server where the bot already runs is not sorted until an admin has seen a preview and pressed **Start sorting**.
- A channel you drag keeps its place, and the bot sorts the others around it. A card in the updates channel lets you undo that.
- You can drag games into categories of your own, for example by genre. They stay there and are sorted inside it, unless you switch that off for the category. Quiet channels still go to the archive, and come back to the category they were in.
- When the category for new games is nearly full, a card says so. You can choose another one, or let the bot open the next.

If your server already has a channel with the name of a game, the bot asks before it makes a second one. When you use the existing channel, only the game's players see it afterwards, with everyone who wrote there in the last 90 days and can still see it. `/managegame` can make it open again.

## What it stores

| Data | How long it is kept |
|---|---|
| Who played which game, and the date they were last seen playing it | 7 days. Also deleted when the person turns automatic adding off or leaves the server. |
| Which games a person has joined or left | While they are in the server |
| Who asked for a channel for a game, and when | 30 days. Also deleted when the person leaves the server. |
| How often admins said "Not now" to a person's request for a game, and until when they wait | While they are in the server, or until the game gets a channel |
| How many people wrote in a game's channel on a day, counted up to 3, and not who. Only where channels are sorted by activity. | 28 days |
| A person's choice to turn automatic adding off | While the bot is in the server, then 30 days |
| Your server's name, icon, owner, language, member count, settings, games and channels, and which admin answered a card | While the bot is in the server, then 30 days, so adding it again within that time restores your setup |

- It never stores or logs statuses, rich presence details, party or server names, usernames or message content.
- If you limit tracking to certain roles, nothing is stored about anyone else unless they join a game themselves.
- To check whether a quiet channel was ever used, it reads who wrote the messages, once, and stores nothing.
- To count how many people write in a channel, it reads who wrote the new messages once a day, and stores only the number.
- When you let it use a channel you already have, it reads once who wrote there in the last 90 days, and adds them to the game.
- Members with direct access to a channel are listed in that channel's permissions, where admins can see them.
- Backups leave out the record of who played what.

Use `/dont-track-me`, the button of the same name in any game's channel, or the switch in `/games` to delete your play record and stop new ones.

## Self-hosting

These steps will work once the rewrite is ready.

You need [Docker](https://docs.docker.com/get-docker/) with Docker Compose.

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. On the **Bot** page, turn on the **Server Members Intent** and the **Presence Intent**, then copy the token.
3. Copy `.env.example` to `.env`. Fill in `DISCORD_TOKEN` and `CLIENT_ID`. The application ID is on the **General Information** page.
4. Add the bot to your server with this link, after replacing `YOUR_CLIENT_ID`:

   ```
   https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&scope=bot%20applications.commands&permissions=395405495376
   ```

5. Start it:

   ```sh
   docker compose up -d
   ```

The database is set up automatically on start. Backups are optional and off until you set them up in `.env`.

### Permissions

| Permission | Why |
|---|---|
| View Channels, Send Messages, Read Message History | Posting messages, checking whether a channel was ever used, and counting how many people write in it |
| Manage Channels | Creating, sorting, moving and archiving channels |
| Manage Roles | Channel permissions, and roles for large games |
| Add Reactions, Create Public Threads | Making archived channels read-only |
| Create Private Threads, Send Messages in Threads, Manage Threads | Games past 480 channels |

The bot does not need Administrator.

### Coming from the old Python version

The importer brings over the games, channels and people of the old bot, from its `guilds` folder. It only writes to the database. It reads your server from Discord and changes nothing there.

1. Use the same application, so that the bot stays the same member of your server. Leave Administrator on for now. The old bot never gave itself access to the channels it made.
2. See what would happen. The old bot may keep running:

   ```sh
   docker compose build
   docker compose run --rm -v /path/to/guilds:/old:ro bot node bot/dist/import/cli.js --from /old
   ```

3. Stop the old bot for good. Two bots with one token would share the events between them.
4. Run the same command again with `--apply` at the end, then start the new bot with `docker compose up -d`. Add `--hold` as well to look around first: the bot then deletes no roles and archives nothing until you end the hold. The report says how.
5. Within a day the bot gives itself access to every channel. Run the command from step 2 again. Once it says that Administrator can be taken away, do that.

Each server is imported once. Running it again changes nothing.

## Licence

[GNU Affero General Public License v3.0](LICENSE)
