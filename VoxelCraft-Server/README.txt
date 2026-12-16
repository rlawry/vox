VOXELCRAFT LAN SERVER
=====================

HOSTING (the PC that runs the world)
  1. Double-click "Start Server.bat".
  2. The first time, Windows Firewall asks whether to allow "node.exe".
     Tick "Private networks" and click Allow. (If you click Cancel by mistake,
     the others can't join: see TROUBLESHOOTING below.)
  3. The window shows the address to join, for example:
         http://192.168.1.42:8080
  4. Leave the window open while you play. To stop, press Ctrl+C or close the
     window. The world is saved when the server stops, and every 10 seconds.

JOINING (any PC on the same Wi-Fi / network, including the host)
  1. Open Chrome or Edge and type the address the server window shows.
  2. Type your name and press Join.
     Use the same name each time to keep your inventory and position.

PLAY TIME RULES
  The game runs only while 2 or more players are on (one player alone waits).
  1 hour of play a day, shared by everyone, counted only while the game runs;
  it starts again at midnight. Monday-Friday nobody can join before 3 pm.
  Uses this PC's clock. Today's used time is kept in worlds\playtime.json.

SAVES
  worlds\world1\world.json        the shared world (seed + every block change)
  worlds\world1\players\*.json    each player's inventory, health and position
  To start a fresh world, stop the server and rename or delete worlds\world1.
  A world made before the terrain update is moved to a folder named
  worlds\world1-old-terrain-<date> the first time the server starts,
  and a fresh world is made in its place.
  The world reaches about 1650 blocks out from spawn in every direction.
  Everything inside the old edge (about 650 blocks out) is unchanged, so
  existing worlds keep their builds; the new land past it appears by itself.
  To keep several worlds:  "Start Server.bat" --world castle

OPTIONS (run from a Command Prompt in this folder)
  "Start Server.bat" --port 8081     use a different port
  "Start Server.bat" --world NAME    play a different world folder

TROUBLESHOOTING
  * Others can't connect but the host can (http://localhost:8080 works):
    Windows Firewall is blocking it. Open "Windows Defender Firewall" >
    "Allow an app through firewall", find node.exe (from this folder's
    runtime\ folder) and tick "Private". Also make sure Windows calls this
    network "Private", not "Public" (Settings > Network > your Wi-Fi > Private).
  * "Port 8080 is already in use": the server is already running in another
    window, or use --port 8081.
  * "The game page is out of date": press Ctrl+F5 in the browser.

The runtime\ folder holds a copy of Node.js (node.exe), so nothing needs to be
installed. Copy the whole VoxelCraft-Server folder to move it to another PC.
Private house settings are stored scrambled, outside this folder, and are not
copied with it: set them again on a new PC with  Start Server.bat --set-secrets
