import os

from django.apps import AppConfig


class PresentationConfig(AppConfig):
    name = 'presentation'

    def ready(self):
        # Reprinting the LAN addresses when the network changes is opt-in:
        # start.sh and portable.py set the flag. Without this guard every test
        # run, `manage.py check` and migration would spawn a thread.
        if os.environ.get("PROCLAIM_NET_WATCH") == "1":
            from . import netwatch

            netwatch.start()
