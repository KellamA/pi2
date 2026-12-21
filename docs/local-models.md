
# Moving from models on this Mac

Earlier versions of pi² could download the Strata engine and a model, prepare them and run them on the Mac, under **Settings › Providers › On this Mac**. pi² no longer does. It connects to providers and model servers instead. A server you run yourself, on this Mac or elsewhere, is connected as an endpoint ([models.md](models.md#a-server-you-run)). This page says what that changes for a model you set up that way, and how to choose another.

## What changes

- **No models are downloaded, prepared, started or stopped by pi².** The **On this Mac** section is gone from Settings › Providers, and Activity and the menu bar no longer list models running on this Mac. A server you run is started and stopped by you, with its own app or commands.
- **Retired models are no longer offered, and nothing takes their place automatically.** A saved choice stays where you made it. A run on it stops before sending anything to a model, even when a model of the same name is available from an endpoint. You choose the replacement ([below](#choosing-a-replacement)).
- **Your history and downloaded files stay in place.** The update neither uses nor deletes the old model files ([below](#what-was-downloaded)).

## Choosing a replacement

1. **Run a model server.** Ollama, LM Studio, llama.cpp and vLLM are common choices on a Mac; Strata, which pi² used before, has an app and a server of its own too. Install it, get a model with it and start it, by its own instructions. pi² does not do any of these for you. A hosted server, or a provider you sign in to or have a key for, works as well.
2. **Connect it on the Mac.** In **Settings › Providers**, under **Hosted and local endpoints**, choose **Add Endpoint…**. Enter the server's address and API style, and a key only if it needs one. Fetch its model list or enter the exact model ID yourself, then tick the models you want to save ([Adding one](models.md#adding-one)).
3. **Say what each model can do**, in the section the sheet gives each ticked model: **Context window, in tokens**, **Can see pictures** and **Thinks before answering** ([What pi² needs to know about each model](models.md#what-pi-needs-to-know-about-each-model)). The settings you chose for the old model (its context size, pictures, requests at once, thinking level) are not carried over.
4. **Replace the old choices you want to use again.** In a chat or conversation outside a project, choose a model in its menu and press **Continue**. For a project conversation, its model menu changes the agent's model; you can also change it in the agent's settings, or for the orchestrator in the project's bar or Settings tab. For agents with no model of their own and the schedules that run as them, change **Default model for new agents** in **Settings › General**. For future chats, change the model under **New chats** in **Settings › Chat**. For a side chat, choose a model in its menu and ask again. These choices are yours; changing a default does not replace an agent's own choice.

A paired iPhone can choose a replacement from the Mac's offered models, and the request goes from the Mac ([From a paired iPhone](models.md#from-a-paired-iphone)). Connect models and manage endpoints and their keys on the Mac.

## What was downloaded

What an earlier pi² downloaded and prepared (Strata's engine, the model's files, what preparing them made, and their logs) is left as it was: in the `local` folder of pi²'s data folder, `~/Library/Application Support/pi2/local`, or in the folder you chose for models in Settings at the time. They take tens of gigabytes.

pi² no longer reads, runs, updates, moves or removes these files, and does not take them into a server you connect. Whether another server can use them depends on that server. pi²'s backups never included them. What to do with them is yours to decide.

## The pages as they were

How pi² got, prepared and ran these models is in the pages as they were in pi² 0.8.19: [getting them](https://github.com/KellamA/pi2/blob/v0.8.19/docs/local-models.md) and [running them](https://github.com/KellamA/pi2/blob/v0.8.19/docs/local-models-running.md). What was found by running Strata and its model on a Mac is kept as a record in [strata.md](strata.md).
