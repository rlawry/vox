VOXELCRAFT LAN SERVER
=====================

HOSTING (the PC that runs the world)
  1. Double-click "VoxelCraft Server.exe".
  2. The first time, Windows Firewall asks whether to allow it.
     Tick "Private networks" and click Allow. (If you click Cancel by mistake,
     the others can't join: see TROUBLESHOOTING below.)
  3. The window shows the address to join, for example:
         http://192.168.1.42:8080
  4. Leave the window open while you play. To stop, press Ctrl+C or close the
     window. The world is saved when the server stops, and every 10 seconds.

JOINING (any PC on the same Wi-Fi / network, including the host)
  1. Open Chrome or Edge and type the address the server window shows.
  2. Pick your name from the list and type its password, or press
     "I'm new here" to make a new name and password.
     Use the same name each time to keep your inventory and position.
  Names, scrambled passwords and bans are kept in
  %LOCALAPPDATA%\VoxelCraft\accounts.json, for every world. Butt's chat
  commands: /kick /ban /unban /bans /resetpass /addtime /help

PLAY TIME RULES
  The game runs only while 2 or more players are on (one player alone waits).
  Half an hour of play a day, shared by everyone, counted only while the game
  runs; it starts again at midnight. Each /addtime from Butt adds another half
  hour, for that day only. Monday-Friday nobody can join before 3 pm.
  Uses this PC's clock.

SAVES
  The world and everyone's inventory are saved automatically on the host PC.
  The world reaches about 1650 blocks out from spawn in every direction.
  Everything inside the old edge (about 650 blocks out) is unchanged, so
  existing worlds keep their builds; the new land past it appears by itself.
  To keep several worlds:  "VoxelCraft Server.exe" --world castle

OPTIONS (run from a Command Prompt in the exe's folder)
  "VoxelCraft Server.exe" --port 8081     use a different port
  "VoxelCraft Server.exe" --world NAME    play a different world

VOICE CHAT
  The voices go straight between the players' browsers (WebRTC), not through
  the server. Voice needs https://ADDRESS:8080 (same port as http); the
  server makes its own certificate, so browsers warn once.
  Files, in %LOCALAPPDATA%\VoxelCraft:
    voice.json                     STUN/TURN servers, read each time someone
                                   joins voice (no restart needed)
    https-cert.pem, https-key.pem  the certificate; replace both with a real
                                   one if you have it, then restart
  To add a TURN server (needed when two players' networks can't reach each
  other directly), edit voice.json:
    {
      "iceServers": [
        { "urls": "stun:stun.l.google.com:19302" },
        { "urls": "turn:turn.example.com:3478",
          "username": "NAME", "credential": "PASSWORD" }
      ]
    }
  Everyone who joins voice is sent these, so don't reuse a password there.
  For home use only, "iceServers": [] keeps it off the internet entirely.

TROUBLESHOOTING
  * Others can't connect but the host can (http://localhost:8080 works):
    Windows Firewall is blocking it. Open "Windows Defender Firewall" >
    "Allow an app through firewall", find VoxelCraft Server.exe and tick
    "Private". Also make sure Windows calls this
    network "Private", not "Public" (Settings > Network > your Wi-Fi > Private).
  * "Port 8080 is already in use": the server is already running in another
    window, or use --port 8081.
  * "The game page is out of date": press Ctrl+F5 in the browser.

"VoxelCraft Server.exe" holds everything the server needs, so nothing needs to
be installed and it can live in any folder.
