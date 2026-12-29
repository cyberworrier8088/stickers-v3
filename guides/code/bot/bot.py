import os
import random

from dotenv import load_dotenv
from slack_bolt import App
from slack_bolt.adapter.socket_mode import SocketModeHandler

load_dotenv()

ANSWERS = ["Yes!", "Nope.", "Ask me after lunch.", "Definitely.", "I wouldn't."]


def answer(text):
    """Work out what to say. Add your own ideas here!"""
    text = text.lower()
    if "roll" in text:
        return f":game_die: You rolled a {random.randint(1, 6)}"
    if "flip" in text:
        return random.choice(["Heads!", "Tails!"])
    if text.endswith("?"):
        return random.choice(ANSWERS)
    return "Try `roll`, `flip`, or ask me a yes or no question."


def make_app():
    app = App(token=os.environ["SLACK_BOT_TOKEN"])

    # runs every time someone mentions the bot
    @app.event("app_mention")
    def on_mention(event, say):
        # reply in a thread, so we don't fill up the channel
        say(text=answer(event["text"]), thread_ts=event.get("thread_ts", event["ts"]))

    return app


if __name__ == "__main__":
    SocketModeHandler(make_app(), os.environ["SLACK_APP_TOKEN"]).start()
