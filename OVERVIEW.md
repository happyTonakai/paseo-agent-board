# Agent Board

One board for every Paseo agent on every host: running, unread, read and archived, with the agent's last reply
and a reply box beside the list.

- Every configured host is read through Paseo's own plugin client API (`useHosts`, `getPaseoClient`).
- Subagents are never listed, and there is no option to show them.
- Unread carries its reason's colour: orange for a permission prompt, red for an error, green for an unread turn.
- Read and archived follow a 24h / 7d / all time window; running and unread are always shown.
- Selecting an agent shows its last complete assistant reply (and your last message); sending a reply moves it to
  Running through the daemon's own agent updates.
