# Changelog

## 0.29.0 - 2027-01-02

### Added

- PrivateTranscribe for Ubuntu 24.04 and 26.04, as a .deb package. Local dictation, pasting into other apps, Read Aloud and AI cleanup work on GNOME, with Wayland or X11. After the first install, new versions arrive through Ubuntu's Software Updater. On Ubuntu 26.04 with Wayland you can hold the dictation key to talk. On 24.04, and with X11, you tap to start and stop. Muting your voice call while you dictate, and highlighting the sentence in the app you read from, are still Windows only. If text goes missing in an app with a menu bar, pick a dictation key without Alt.

### Changed

- You can check for updates at the bottom of the sidebar, next to the version number. The answer shows in the same place. The Updates section in General settings is still there.
- A saved GPT-4.1 or GPT-4.1 Mini moves to GPT-6 Luna on 14 January 2027, the day OpenAI stops them, and the app tells you once.
- An API key is saved once you stop typing, press Enter or leave the field, instead of on every keystroke. Quitting or installing an update right after waits up to 3 seconds for the save.
- Clear Cache deletes the Parakeet model as well as the Whisper models, and says so before it does.
- The app asks our server for the newest GPU engine version only when the GPU engine card in General settings is open. Before, every launch asked.
- The Try Parakeet card says when the model is already on your PC, instead of naming a 670 MB download.
- On Windows the installed app takes about 137 MB less disk space. It no longer carries the macOS and Linux files of one of its libraries.

### Fixed

- Every setup step opens at its top. Before, a step after a long one opened scrolled down, with its heading out of sight.
- Quitting during setup's Parakeet speed test no longer deletes the model you just downloaded, and setup never deletes a Parakeet model that was there before.
- The Control Panel fits a screen smaller than its usual size, so the Next button in setup stays in view.
- When your PC can't encrypt an API key, the key field says that the key is saved unencrypted. Before, it gave no warning on Windows.
- A settings file the app can't read is left as it is. Before, the next save replaced it, and lines you had added by hand were lost.
- After a paste that failed, pressing the dictation key right away starts a new dictation. Before, that press could do nothing.

### Security

- Every .dll and .node file the app installs on Windows is signed, not only its programs.

## 0.28.3 - 2026-12-13

### Fixed

- Clicking the dictation overlay during a voice call no longer minimizes it when your mute key is Ctrl+M. You can keep your existing Discord shortcut.
- If Windows hides or minimizes the overlay during recording, PrivateTranscribe brings it back once. The overlay stays hidden if you snooze it or turn it off.
- Pressing Escape while the microphone opens cancels the recording. Before, the overlay could disappear and the microphone would start recording anyway.

## 0.28.2 - 2026-12-13

### Changed

- The sidebar no longer shows the "Installed build" label, which every user saw and which told them nothing. Development copies keep their label.

### Fixed

- Setup finishes on a PC with no microphone. Before, the Permissions step waited for a microphone to open and Next never became available. Next now follows your Allow. With no microphone the card says Allowed and explains that dictation needs one and file transcription works without. A microphone plugged in later is picked up without another click. When Windows blocks the microphone you can still continue, and the Privacy button stays on the card.
- Local Whisper keeps repeated digits. Before, a code that ended in five equal digits could lose all five.
- Local Whisper no longer ends a dictation with a long sentence you never said, such as an unrelated introduction. A last sentence that starts too late to be said in the audio after you stopped talking is dropped. Short endings and sentences the app cannot time stay.
- A quiet word after a loud sentence, such as a soft "thank you", is no longer cut from the dictation.
- A short reply after a pause, such as "thank you", is kept, and breathing alone no longer turns into one. The app now goes by how long you actually spoke, with both Whisper and Parakeet.
- The app quits fully when you close it. Before, a step that failed while quitting could leave it running, in 15 of 200 test launches.

## 0.28.1 - 2026-12-12

### Changed

- Your text is pasted sooner once it is ready. From the moment the app starts the paste until the text is in the field, the time went from about 194 ms to about 131 ms in Notepad, and from about 175 ms to about 132 ms in a browser text box, as a median of ten pastes each. The app saves a dictation to History in one disk write, hands the program that pastes for it the text directly, where that program used to read the clipboard back, and no longer waits two fixed pauses before pressing Ctrl+V. It still waits until no other program holds the clipboard.

### Fixed

- PrivateTranscribe starts when its history file is damaged. Before, it stopped at "PrivateTranscribe Startup Error" on every launch. The damaged file is kept next to a new one, and the Control Panel says where it is and what started fresh. History, Correction Memory, Action Engine actions and the stats and streak start empty, and the dictionary is kept.

## 0.28.0 - 2026-12-11

### Added

- With debug logging on, each dictation writes one line with the time of every stage from key release to paste, and the app logs how long after launch the program that watches your dictation key is ready. The line holds durations only, never what you said.

### Changed

- Your text is ready sooner after you release the dictation key. On a 6-second dictation with local Whisper Large on an NVIDIA graphics card, the time from releasing the key until the text is ready to paste went from about 850 ms to about 460 ms, and from about 680 ms to about 310 ms with the language set. The app no longer waits a fixed quarter of a second for the recorder after you release the key, and it gets speech detection ready while you talk.
- The program that watches your dictation key is ready about 0.7 seconds after the app starts, instead of about 3.6 seconds, as a median of five starts.
- Lowering other apps' volume when you start dictating, and restoring it when you stop, is near instant. It now takes about 13 ms and 10 ms, down from about 400 ms, as a median of ten runs. The first time after the app starts, or after three minutes without it, lowering still takes about 375 ms.
- While the dictation overlay is snoozed or hidden, the app no longer checks the mouse 20 times a second.
- The app watches for voice calls only while "Mute my voice call while dictating" is on. Turning the setting on or off takes effect at once.
- The app runs on Electron 45.6.0, up from 45.2.1.

### Fixed

- AI cleanup works again for anyone who picked GPT-5 Mini, GPT-5 Nano or GPT-4.1 Nano, which OpenAI has shut down. When the app starts, or imports a settings backup, it moves a saved choice of one of them to GPT-6 Luna, the cheapest OpenAI model in the list. Before, every dictation was pasted without cleanup after the cleanup failed, until you picked another model yourself. A custom endpoint keeps its model. The three models are gone from the list, which now offers GPT-6 Luna and GPT-6.1 Terra.
- The OpenAI models that shut down next are moved for you on their dates, even while the app keeps running. Whisper, GPT-4o Transcribe and GPT-4o Mini Transcribe move to GPT Transcribe on 26 February 2027. GPT Transcribe costs more a minute than GPT-4o Mini Transcribe, and OpenAI offers nothing cheaper. Each model leaves the list on its date.
- When the app moves a saved model, the Control Panel says so once, the next time it is on screen, with the old model, the new one and where to pick another.
- Locking the PC during a hands-free dictation ends it, and its text goes to History and the clipboard without being pasted. After you unlock, a notice says where the text is. Before, the recording kept going through the lock.
- Locking the PC while you hold the dictation key, or a Windows security prompt that opens while you hold it, ends the dictation with nothing pasted. Before, the key release never reached the app, so the recording could keep going after you unlocked.
- If Windows stops sending keys to the app, or the program that watches your dictation key stops answering, the app notices and restores it within a few seconds. Before, the dictation key could stop working without a word until the app was restarted.
- A dictation that only picked up breath or room noise no longer goes to AI cleanup. The speech engine can hear such noise as a stock phrase like "Thank you.", which the app drops. Before, cleanup could reword the phrase so the app no longer knew it, and it was pasted. A cloud cleanup model was also paid for a dictation that was then dropped.
- Local Whisper no longer ends a dictation with a subtitle credit it wrote over the silence after you stopped talking, such as "Danske tekster af Nicolai Winther" or "Subtitles by the Amara.org community". A credit line Whisper is known to invent is removed from the end, and another credit-shaped line goes only when Whisper placed it after the detected end of speech. A sentence you say that only looks like a credit, such as "Transcribed by Sarah Jensen", stays. The AI cleanup prompt also asks for a known credit to be removed. A dictation that starts with a credit and goes on with real speech is no longer thrown away whole.
- A dictation that only opens like a subtitle credit, such as "Subtitles by Friday would be great.", is no longer thrown away. The app now drops a dictation as an invented credit only when every sentence of it is a credit line Whisper is known to write, with any engine.
- Saved names that are also everyday words, such as Hans or Will, no longer change normal sentences in your dictations.
- General settings no longer pushes the GPU engine download on a PC whose graphics card is not NVIDIA, and "GPU transcription restored" appears only when dictation really runs on the graphics card again.
- When the GPU engine starts but finds no graphics card it can use, the app says once per session that dictation runs on the CPU.
- Stopping Read Aloud while it still shows that it is preparing now stops it. Before, the reading started anyway a moment later. A second reading started while the first was still preparing also no longer loses to the first one.
- Skipping to the next or previous sentence in Read Aloud while it shows "Preparing" plays the sentence you skipped to. Before, the reading stayed on "Preparing" until you pressed Play.
- Skipping forward several times in Read Aloud and then back plays the sentence you went back to straight away, also while the voice is still loading. Before, it waited for the sentences you skipped past.
- Read Aloud reads every sentence to its end, with its words highlighted. Before, a sentence of more than about 480 characters, or a shorter one full of numbers, abbreviations such as "km" or "api", or text in another language or script, could stop partway and lose its word highlight. A sentence too long to read in one go is now read in parts, split at a comma or a space, with no extra pause where it is split.
- Pressing Play/Pause while Read Aloud prepares a new text no longer starts the previous text again. Before, the old text could start playing, and one of its sentences could later play in place of a sentence from the new text.
- Read Aloud frees the memory of a reading when it ends or is stopped, and keeps only the last few sentences while it reads. Before, a finished reading kept all its audio until the next one started, about 58 MB for 10 minutes of reading.
- When Read Aloud cannot find the sentence it reads in the app you read from, it looks for it less and less often, and not at all while the reading is paused. Before, it looked again every 50 ms for as long as the reading lasted.
- When AI cleanup through Claude Code fails, the app shows Claude Code's own reason. Before, "Try cleanup" said only "exit code 1", and a dictation's notice said "Claude Code returned an error" even when Claude Code was not signed in. A Claude Code usage limit now has its own notice.

### Security

- The app checks the GPU engine before it runs it. The download must match a known fingerprint, and the engine's own files must be signed by Julsgaard Products, with the Visual C++ runtime beside them signed by Microsoft. Until the check passes, dictation runs on the CPU. An engine that is not signed shows "Not verified" on the GPU engine card in Settings, and a reinstall clears it. When Windows cannot finish the check, the app tries again later, and when the PC does not allow PowerShell to run, the card shows "Check blocked" and says an administrator can allow it. Before, the app ran whatever engine the download server sent.

## 0.27.0 - 2026-12-06

### Changed

- The app runs on Electron 45.2.1, up from 43.8.4.

### Fixed

- Parakeet downloads again. Since 7 November every new download failed its checksum, because the file the app fetched was replaced upstream with a re-exported model. The app now fetches the same model files as before from a fixed Hugging Face revision that cannot change, a 670 MB download instead of 487 MB. A Parakeet model you already have stays as it is.
- In Converse, interrupting while a follow-up question is being answered and the previous answer is still playing tells Claude which sentence you cut off and what you heard before it. Before, it told Claude you heard none of the answer, and after an answer that had played to the end, it said that answer was never spoken.
- A finished transcript on the Transcribe page stays when a file is dragged over the page and away again, or when something that is not a file is dropped on it. Before, the transcript disappeared from the page for good, so with History off it was lost.
- On the Transcribe page, a video without sound now fails with "This file has no audio track", and a file that is not really audio says it could not be read. Before, the page showed several lines of FFmpeg log instead, with the path of a temporary file in your Windows user folder.
- A value the app saves to its settings file can no longer add a setting of its own. Before, a Unicode line separator in a value, such as the local AI model name a window sends at startup, split it into two lines, and the next start read the second line as a setting.
- An idle shutdown of more than about 24 days no longer keeps the app busy. Before, the speech engine or local AI server checked whether it was idle every few milliseconds for as long as it stayed loaded. A settings import accepts any number for the local AI server's idle shutdown.
- In setup, pressing "Skip for now" and then Back no longer leaves out the GPU engine. Before, a model you then downloaded came without the engine, and Next finished setup on the processor on a PC with an NVIDIA card.
- In setup, when a new language switches the model after the graphics card test, the test waits until the new model has downloaded. Before, it ran at once on the missing model, said "Whisper did not start", and kept saying so after the download until you pressed "Try the graphics card again".
- In setup, "Try the graphics card again" tries the card at once. Before, after the card had failed once, it failed again straight away for up to 30 minutes, because the app waited before it tried the graphics card again on its own.
- On the Correction Memory page, a correction the app could not save or delete shows why, and the words or the row stay. Before, a failed save cleared the fields as if it had worked, and a failed delete took the row away until the page reloaded.
- A file you copied in File Explorer is still on the clipboard after a dictation is pasted, and after the Read Aloud shortcut reads your selection. Before, only the dictated text was left, or nothing at all after Read Aloud, so pasting no longer gave you the file.
- Read Aloud reads right after its voice engine was restarted, for example after you deleted a voice model or a reading timed out. Before, the first reading after that could fail although the new engine was working.
- A dictation that needs another Whisper model than the file being transcribed is refused, with the notice "A file is being transcribed". Before, it restarted the engine under the file, which then failed partway and lost what it had transcribed. This happened with English speaker labels, which run on their own model.
- The dictation overlay reloads itself if its page crashes. Before, the hotkey did nothing until the app was restarted.
- When setup cannot save your API keys, it stays open, so the next start shows setup again. Before, it marked itself finished first, and the next start skipped setup with the keys never saved.
- When an API key cannot be saved, a notice says "Could not save the key. It works until you close the app." Before, every save looked like it worked, and the key was gone at the next start.
- A settings import names a custom endpoint address it could not use, such as plain http:// to another PC, and refuses a recording volume or local AI idle shutdown outside what Settings allows. Before, the address was dropped while the import said everything was imported, and any number was taken.
- If the program that watches your hotkey on Windows crashes, it is started again, up to twice, and after that a notice says so. Before, Hold and Both modes stopped working without a word. A hotkey that program cannot watch now gets a notice too.
- When AI cleanup is on and a dictation is pasted without it, a notice says why, such as a refused API key or no connection, once for each kind of problem. Only the key of the provider you chose counts now. Before, a key for another provider made cleanup look ready, and dictations were pasted raw with no word why.
- "Update correction" on the Correction Memory page replaces the old target. Before, both stayed in the list, and the old one could keep winning.
- A correction whose new words hold a $ sign is written exactly as you typed it. Before, "$$" became "$", and "$&" or "$'" put other words from the dictation in its place.
- A model or engine download survives a dropped connection at its very start. Before, one network blip in the first request failed the whole download, though a blip later on was retried.
- A model download that was cancelled, or stopped by quitting the app, while its file was being checked finishes on the next try. Before, it failed with "HTTP 416", deleted the downloaded file and had to start over.
- The GPU engine card shows the error and offers the download again when a download fails or is cancelled, also one started elsewhere. Before, it said "Downloading" until you left Settings.
- The Action Engine no longer offers "Switch dictation mode" or the "Switch to Push-to-Talk" template, which never switched anything. Actions of that type you already saved still show.
- Deleting the Whisper model you dictate with no longer switches dictation to the English-only speaker model.
- A local AI model that does not finish loading within a minute is shut down. Before, it kept running in the background and held its memory until the next cleanup or until you quit the app.
- Deleting the local AI model in use, or all local AI models, shuts the model down first. Before, the model kept running in the background from a file that was gone.
- The local AI model no longer keeps running in the background after you quit the app. Before, this happened when its server was slow to stop, or when two cleanups started it at the same moment.
- Quitting the app while the Whisper engine is still starting no longer leaves an engine running after the app has closed.
- With the assistant name field cleared, the AI answers to "PrivateTranscribe", the name the AI Enhancement page shows. Before, it answered only to "Assistant".
- Claude Code is found when you installed it with npm or WinGet, and Check again finds it when you installed it while the app was open. Before, only the native installer worked, and only after a restart.
- When Claude Code is missing, AI Enhancement links to its install page and says the Claude desktop app alone is not enough. A dictation that could not be cleaned up because Claude Code is missing says Claude Code was not found.
- The Dictionary page opens when the saved word list holds an entry that is not a word, such as one from an edited settings file. Before, the whole control panel showed "Something went wrong", and an import could save such an entry.
- A Dictionary word that ends in æ, ø or å, such as Bodø, is now written the way you saved it. Before, it was never matched, and a saved word could change part of a longer word: with "Kim" in the Dictionary, "kimære" became "Kimære".
- On the Action Engine page, an action you are testing stays locked while you test another one. Before, pressing Run on a second action unlocked the first while it was still running, so it could be started twice.
- On the Dictionary page, the dialog for "Clear all" names its button "Clear All". Before, it said "Confirm", so the button did not say that it deletes every word.
- When Parakeet fails its speed test, dictation goes back to the Whisper model you had. Before, it switched to the model picked for your PC, even when that model was not downloaded, so the next dictation failed.

### Security

- The app no longer includes the ws library. The app never used it, and the version it carried had a published security advisory.

## 0.26.2 - 2026-11-13

### Fixed

- The Read Aloud shortcut reads the text you selected again. Since 0.25.0 it read whatever was already on the clipboard instead, and the word being spoken was not marked in the app you read from. The installer had also started to carry the project's docs, tests and build scripts, which it no longer does.
- A new or corrected API key for AI cleanup is used by the very next dictation. Before, dictation could keep using the old key for up to an hour, so cleanup could keep failing without a message while the Test button worked.
- A local AI model now becomes the active model when its download finishes, even if you have gone to another page, unless you chose another provider or model meanwhile. Before, it sat unused, and if it was your first local model, dictation was pasted without cleanup.
- The control panel no longer stops at "Something went wrong" on every start when the history cannot be read from the database. It opens and shows an empty history.
- With the Correction Memory beta turned off, cloud transcription no longer gets spelling hints taken from your confirmed corrections. Before, hints kept from an earlier local Whisper dictation could still be sent, until the next one or a restart. Words that a correction has added to your Dictionary are Dictionary words and are still sent.
- Cancelling a dictation with Escape while it is being cleaned up now also stops the cleanup. Before, the next dictation could be pasted without AI cleanup while the cancelled cleanup kept running, for up to several minutes.
- Changing the thread count or the GPU setting while a file is being transcribed no longer stops that transcription. The new setting takes effect on the first transcription after it. Before, the file failed with "socket hang up" and the part already transcribed was lost.
- Pressing the Read Aloud shortcut again before the reading has started no longer replaces what you had copied. Before, your clipboard could end up holding a line of marker text with "pt_sentinel" in it, and a copied image or formatted text was gone.
- A file transcription keeps running when you dictate with the same Whisper model while it works. Before, starting a dictation could restart the Whisper engine under the file. The file then failed with "socket hang up" and the part already transcribed was lost. A dictation that needs another model than the file still restarts the engine.
- Turning Debug logging off stops the log file at once. Before, the app kept writing to the file until it was restarted, and some of those lines could contain words you had dictated.
- Letters outside the English alphabet, such as æ, ø and å, no longer turn into odd symbols ("��") now and then in a long transcript or in text cleaned up by the local AI model. It happened when the answer from the local engine arrived in more than one piece and a letter was cut in the middle.
- A long dictation started right after you cancelled another long one, while that one was still being processed, keeps all its text. Before, the cancelled dictation could finish in the background and wipe what the new one had transcribed so far, so only the end of it was pasted.
- A Whisper engine that is slow to shut down, for example when it is stuck in the graphics driver, no longer knocks out the engine started after it. Before, the next dictation could fail, or an extra engine could keep running in the background and hold its memory.
- A local AI cleanup that is still running when the cleanup model's unload timer runs out now finishes. Before, the model was unloaded in the middle of the cleanup, and the text was pasted without cleanup and without a notice. This mostly showed with a short unload time or a long text on a slow computer.
- Pressing Escape while the app is stuck finishing a dictation cancels it for good, and you can dictate again right away. Before, the cancelled dictation could still be transcribed and pasted about 30 seconds later, into whatever window was in front by then.
- A dictation keeps recording when another audio device, such as headphones, a dock or a screen with speakers, connects or disconnects while you speak. Before, the microphone was cut off at that moment and the rest of what you said was missing from the text.

## 0.26.1 - 2026-11-09

### Fixed

- With speaker labels on, a sentence stays on the line of the person who said it. Before, its last words could land on the next speaker's line, such as "How accurate is it with a strong" on one line and "accent?" on the next.

## 0.26.0 - 2026-11-09

### Added

- With speaker labels on, every speaker's turn starts with the time it began, for example "[00:01:23] Speaker 1: Thanks for joining me." The times show on the Transcribe page, in copied text and in the TXT download, so you can find a quote again in the recording. When one person talks for more than a minute, a new line with its own time starts at the end of a sentence. Transcripts without speaker labels and the SRT subtitle file are unchanged.

### Fixed

- The word count on the Transcribe page counts only the spoken words. Before, it also counted the time and speaker name in front of each line.

## 0.25.0 - 2026-11-09

### Added

- If your NVIDIA graphics card is not used for dictation, Home says so and offers to download the GPU engine, about 750 MB. "Keep using the processor" hides the card for good.

### Fixed

- On a PC with an NVIDIA graphics card, setup downloads the GPU engine together with the Whisper model, and Next waits until Whisper runs on the graphics card. Before, the engine was an optional button further down the page, and setup could finish with Whisper running many times slower on the processor without saying so.
- When the GPU engine cannot download or cannot run, setup says why and offers to try again. Using the processor instead is your own choice, never a quiet fallback.
- The microphone stays off until you press Allow. Before, the microphone test and the dictation hotkey worked during setup without it. If you finished setup on an earlier version, your microphone keeps working.
- Setup explains that Windows does not ask desktop apps before they use the microphone, and the Settings button reads Allow instead of Test.
- On a PC without an NVIDIA card, setup picks Whisper Turbo for languages other than English, because the smaller models are weak in Danish and many other languages. Setup says it will be slower on that PC. A large model you pick yourself gets the same note.
- AMD and Intel graphics cards are found again on Windows 11 24H2 and later. Before, setup said "No GPU Detected".
- Setup waits up to 15 seconds for an NVIDIA card to answer, up from 5. Laptops with both an NVIDIA and a built-in graphics chip could miss the NVIDIA card while it woke up.
- Going back to the hardware step in setup keeps the choices you made after it, and retrying hardware detection applies the new result.
- Setup's safe defaults say Whisper Base, which is what they choose. Before, the text said Turbo.
- The model you pick in setup stays picked. Before, setup could swap it for another model already on disk.
- A model download that fails says why, for example no internet or a full disk, instead of only "Failed".
- Cancelling the GPU engine download shows that you cancelled it, with a way to start it again.

## 0.24.2 - 2026-10-24

### Fixed

- Saved API keys are no longer lost when Windows cannot read the key file at start. Before, the app wrote an empty key file over it a few seconds later. Now the file stays until you save a key, and the next start reads it again. If you save a key first, the old file is kept beside the new one.
- History is no longer cut to 50 dictations when the app's window settings are lost, and the dictionary is no longer replaced by the default list.
- Importing a settings file never deletes history. A file with a lower history limit than this PC's is skipped, and the import summary says why. The import now also takes a history limit above 10,000, and an idle shutdown of 0, which keeps the local speech engine running.
- An imported dictation hotkey works at once. Before, the old hotkey kept starting dictation until a restart.
- A dictation hotkey that Windows refuses is not kept, and the old one keeps working. Before, a refused key such as "-" could take over that key in every app while the old hotkey stopped working.
- A microphone that never opens shows "Microphone Not Responding" after 15 seconds. Before, the hotkey did nothing until the app was restarted.
- A long dictation no longer stays on processing forever when its recorder stops answering, which can happen when the microphone is unplugged.
- A silent minute in a long dictation adds nothing to the text. Before, Whisper could put an invented "Thank you." or "[Music]" in the middle of the text, the app showed "No Audio Detected", and with cloud transcription the minute was sent four times and marked as missing.
- A minute of a long dictation that fails to transcribe is retried, and marked once with "[... missing section ...]" if it still fails. Before, a minute local Whisper could not transcribe could vanish with no mark, and the mark could come out broken or twice.
- The last retry of a long dictation keeps the language the dictation started in.
- A dictation you cancel with Escape is never sent to OpenAI. Before, with the OpenAI fallback turned on, a cancelled dictation whose local transcription then failed was still uploaded.
- When the paste helper hangs or crashes after it has pasted, the app no longer asks you to press Ctrl+V, which pasted the text twice.
- Local Whisper is no longer marked as stopped after one slow health check. Before, the next dictation restarted it and waited for the model to load again.
- A recording the app cannot convert shows "Audio conversion failed" instead of FFmpeg's raw output.
- Temporary audio left behind by a crash is removed the next time the app starts. Only files the app made itself and that are more than a day old are removed.
- The local AI model no longer loads at every login while AI enhancement is off.
- Installing an update installs the version the app says is ready. Before, an older downloaded update could be installed after a newer one was found, and a pulled update could still install itself when you quit.
- Correction Memory again offers to learn from a correction you copy after a dictation. Before, the offer never appeared.
- ".gitignore", ".NET" and other words that start with a dot keep the space in front of them.
- Repeated words are collapsed only as whole words. Before, "the the theory" could come out as "theory".
- Dictionary words that start or end with a letter such as ø, æ or å, like "Østerbro", now get the dictionary's capitals, and "tuborgøl" no longer turns into "tuborgØl". Words such as ".NET" and "C++" are matched too.
- Parakeet leaves no stray "?" or "!" where it removed a filler word. Before, "Hmm? I don't know." pasted as "? I don't know."
- Chinese, Japanese and Thai dictations of 20 seconds or more no longer get a false "may be incomplete" warning.

## 0.24.1 - 2026-10-20

### Fixed

- AI cleanup can no longer hold up a dictation. If the AI provider does not answer in time, your words are pasted as you said them. Before, a provider that never answered kept the dictation waiting, and every later cleanup that session was skipped.
- A wrong or expired API key fails at once. Before, it was tried three more times, which added about 7 seconds to every dictation.
- A long dictation is no longer cut short by AI cleanup. If the AI's reply stops at its length limit, your dictation is pasted without cleanup instead of the shortened text.
- AI cleanup works with Claude Sonnet 5 and Claude Opus 5.
- Choosing a custom AI endpoint whose model has the same name as another provider's no longer skips cleanup.
- A Windows volume of 0% stays at 0% after a dictation. Before, it came back at 100%.
- Pressing Escape during a recording puts back the volume, paused media and your voice call's mute key.
- A quick tap of the dictation hotkey no longer keeps your voice call muted for up to 10 minutes.
- If the app closes or crashes while it holds your call's mute key, it lets go of the key the next time it starts.
- Smart Context now works with Parakeet and cloud transcription. It reads the window when the dictation starts, so the text comes from the window you dictated into. Before, only local Whisper got the window text in time.
- Smart Context names the real app in front, so editors are recognised for active file context and password managers are recognised by their program name.
- Window titles with ø, æ and å reach AI cleanup as written.

### Security

- Smart Context removes more secrets before any text goes to AI cleanup, including whole provider API keys, private keys, passwords in config files, XML and command lines, and password labels in Danish, Norwegian, Swedish, German and French. If removing them fails, none of that text is sent.
- Smart Context reads only the file your editor's title names, and never a file whose name says it holds secrets or credentials. The part of the file it reads goes through the same redaction as the window text.
- Smart Context reads nothing from more password managers, such as Keeper and a browser's saved passwords page.
- The local Whisper log no longer records the words from your dictionary or the file names Smart Context found, only how long that list is.

## 0.24.0 - 2026-10-20

### Added

- While Read Aloud speaks, the round overlay button shows bars that move with the voice, the same way it shows your voice while you dictate. The bars rest while a read is paused, and the button goes back to the logo when the read stops.

### Changed

- On PCs with 3 or 4 cores and no hyper-threading, Parakeet leaves one core free. One busy background program no longer slows a dictation down as much. In our tests it made Parakeet 1.6 to 1.9 times slower before, and now at most about a third slower.

### Fixed

- Speaker labels work in the installed app. In 0.23.0 they failed every time.
- If speaker labels fail, the Transcribe page keeps the transcript and shows it without speaker names, with a note that says why. Before, the whole transcript was lost.
- Local Whisper works when your Windows user folder has letters such as ø or æ in its name, or letters from another alphabet such as Greek or Chinese.
- Converse no longer freezes the whole app when an answer contains a numbered or lettered list.
- Reset app data deletes your saved API keys, history, settings and logs. It restarts the app to finish the job and lists anything it could not delete. It removes only this app's own folders, never a linked folder or the Whisper models other programs keep. Before, it reported success while some of your data stayed on disk.
- Dictation records from the Windows default microphone while the microphone you picked is unplugged, as the microphone picker says, instead of stopping with an error. With no microphone at all, the error says no microphone was found.
- Every key the hotkey picker offers works, including the arrow keys, Enter, Print Screen, the number pad and media keys, alone or with modifiers. Before, such a hotkey could be saved but never started dictation.
- Hotkeys made only of modifiers, such as Ctrl+Shift, start dictation with the left or right keys, pressed in any order. They start once the keys are held alone for a moment, so another shortcut such as Ctrl+Shift+T, a mouse click or drag with the keys held, or typing with AltGr does not trigger them.
- After Ctrl+Alt+Del, a Windows permission prompt or locking the PC, a key you let go of there no longer counts as held, so a hotkey no longer fires on the wrong keys.
- Parakeet and speaker label models download and install when your user folder name uses letters from another alphabet, such as Greek or Chinese.
- Auto-start can be turned off when your user folder has letters such as ø in its name. The switch shows its real state, and changing it no longer reports a false security software error.
- Changing the dictation language, Translate to English or the custom transcription address applies to your next dictation, without a restart.
- Converse no longer repeats a sentence after a pause, such as while the agent runs a tool, and no longer stays on speaking after the last sentence.
- Converse and Agent mode use your own Claude Code sign-in and setup, such as Bedrock or a gateway, the way Claude Code does in a terminal. The Anthropic API key saved in the app is no longer used for them.
- The suggested local Ollama address can be saved as a custom AI endpoint, and an endpoint that needs no API key works without one. Custom addresses accept plain http on this PC and https for any host, and a refused address shows why under the field.
- You can type an address into the custom transcription Endpoint URL field. Before, only a pasted address was kept.
- Local AI cleanup loads its model once with room for any dictation. A long dictation no longer makes the model load again, and the memory it reserves stays small.
- The Read Aloud word highlight hides when another window covers the app being read, and comes back with that app.

### Security

- API keys saved in the app stay inside the app. Programs it starts, such as Claude Code in Converse and the commands it runs, do not receive them. A key you set in Windows yourself is no longer replaced by the saved one.
- With the custom AI endpoint selected, dictation text goes only to that endpoint, whatever the model is called. With custom transcription selected, audio goes only to the address you entered. If the address cannot be used, the app stops with the reason and sends nothing to another provider.
- Temporary dictation audio always stays in your own Windows temp folder, also when its path has a space or letters such as ø. At startup the app deletes audio that older versions left in a shared folder.
- The whisper.cpp and llama.cpp engines in the installer come from fixed versions that are checked against a SHA-256 fingerprint when the app is built. The push-to-talk key listener is built only from the app's own source code.

## 0.23.0 - 2026-10-17

### Changed

- Local Whisper now cuts a file at pauses in speech into pieces of up to 30 seconds and sends only the speech. Files no longer pick up invented sentences in quiet stretches or drop spoken ones, and timestamps and speaker labels keep their place in the file. In our tests on 10 minutes of Danish speech, wrong words fell from about 40% to about 15%.
- The Transcribe page shows a progress bar for most files, because each finished piece is a real step.
- Dictations longer than a minute are transcribed while you talk instead of after five minutes, so stopping leaves only the last part to wait for. With Whisper Turbo on a PC without a graphics card, the wait after a two-minute dictation fell from 17-36 seconds to 5-9 in our tests.
- A dictation is only split where you pause for at least 0.6 seconds, so a cut no longer lands on a breath in the middle of a sentence.

## 0.22.0 - 2026-10-11

### Added

- Parakeet is back as a local dictation engine. It now runs inside the app and opens no network port.
- Setup picks Parakeet on a PC without an NVIDIA card, or with one under 6 GB of video memory, when the PC has at least 4 cores, AVX2 and 8 GB of memory and every language you speak is one Parakeet supports. A 10-second speed test runs after the download, and if Parakeet is too slow, setup deletes it and goes back to Whisper.
- The Dictation page lets you choose Parakeet or Whisper, and says why when your PC cannot run Parakeet. If you use Whisper on a PC that suits Parakeet, a one-time card offers the switch.
- When a Parakeet dictation fails, the same recording is transcribed with an installed Whisper model instead. Cloud transcription is tried only if you allowed it and no local Whisper model could run.

### Changed

- Parakeet dictation leaves out hesitation sounds such as "uh". Sounds that are real words in a language you speak, such as Danish "er", stay.
- Parakeet's language list names the 25 languages the model supports, Danish included.
- If you used Parakeet before 0.21.0, the app moves you to Whisper once. You can pick Parakeet again on the Dictation page.
- When the app cannot read your hardware, setup picks Whisper Base instead of Turbo, which is slow without a graphics card.

### Fixed

- Parakeet and speaker detection models install correctly on PCs with Git for Windows on the PATH.
- A model download that gets a 404 no longer leaves an empty temporary file behind.

### Security

- Read Aloud ships with sharp 0.35.5, which fixes the libvips and libheif flaws in the version it used before.

## 0.21.1 - 2026-10-06

### Fixed

- Read Aloud puts back everything you had copied, including images and formatted text. It used to keep only the plain text.
- Settings backups include your Read Aloud voice and reading speed and the call-mute shortcut and switch.
- Importing settings no longer shows Import Failed after the import worked.
- Screen readers announce the name of every settings switch and every dictionary remove button.

### Security

- The app runs on Electron 41.10.6, up from 41.5.0, which fixes several Electron security issues.
- The tar, js-yaml, ws, form-data and electron-updater libraries the app ships with are updated to versions that fix published security advisories.

## 0.21.0 - 2026-10-06

### Changed

- PrivateTranscribe is open source under GPL-3.0-or-later, and the source code is on GitHub at github.com/PrivateTranscribe/PrivateTranscribe.
- Converse, Agent mode and the Action Engine are behind a new Experimental features switch in Settings, off by default. If you use them, turn the switch on and your saved settings for them come back.
- Every Whisper, Parakeet, Read Aloud, speaker detection and local AI model download is checked against a fixed SHA-256 fingerprint before it is used. A file that does not match is deleted.
- The app uses the Manrope font.
- Copies built from the source code never check for updates and send no usage analytics. The official installer is unchanged.

### Added

- Coding prompt instructions you can edit, with save and reset, kept separate from the writing style.

### Fixed

- Local Whisper dictation no longer splits words with stray spaces.
- Coding enhancement with a local model keeps to the words you said instead of writing code of its own.
- The microphone meter recovers when it freezes during startup.
- Saving settings keeps lines you added to the .env file yourself, such as the debug log level.
- Lowering the music while you record works when your Windows profile path contains a curly quote.
- GPT-OSS 20B downloads again.

### Security

- The local AI server and the local Whisper server answer only the app. Each start makes a new random key or path, so a web page can no longer reach them.
- The retired Parakeet server can no longer start. It listened on every network interface without a password.
- Smart Context takes a file name only from a known code editor's window, so a web page title cannot choose which file is sent to a cloud model.
- The app opens only its own page as a local file, and a file dropped outside the Transcribe drop zone is refused instead of opened.
- Converse starts Claude Code with only your own Claude Code settings. A project's hooks, MCP servers, skills and instruction files load only after you choose "Use this folder's setup", and only while those files match what you were shown. The approval card shows the whole request.

## 0.20.2 - 2026-09-29

### Fixed

- GPU transcription starts on PCs without the Microsoft Visual C++ Redistributable, instead of falling back to the CPU. The app now places the Microsoft runtime files the GPU engine needs beside it, so an engine you already downloaded works without downloading it again.

## 0.20.1 - 2026-09-29

### Fixed

- Parakeet transcription and Read Aloud start on PCs without the Microsoft Visual C++ Redistributable. The app now ships the Microsoft runtime files both engines need, instead of relying on a copy another program installed.

## 0.20.0 - 2026-09-29

### Changed

- PrivateTranscribe is free. Every feature is included, with no account, no license key and nothing to buy.
- There is no daily word limit for dictation or file transcription, and coding prompt shortcuts no longer have a daily allowance.
- Converse is included for everyone.
- Dictation enhancement, Correction Memory, Smart Context and Action Engine are unfinished, so they stay off until you turn on Beta features in Settings. Approved testers keep them on after updating.
- The installer lists every open-source part it ships, with its license, in THIRD_PARTY_NOTICES.md. NirCmd is no longer bundled.

### Added

- Read Aloud has a reading speed setting from 0.75x to 2x. It applies from your next reading.
- File transcription lets you set the speaker count from 1 to 10, and Auto finds up to six voices. On Auto, laughter, crosstalk and short fragments are less likely to be counted as extra speakers.

### Fixed

- A dictation is no longer dropped as silent when the microphone sends a few seconds of exact silence first, as a noise-gated microphone can. When the level meter reads nothing, the app now checks the recording itself before discarding it.
- The first Read Aloud of a session starts about 0.1 seconds sooner again.
- Local speaker labels keep short and repeated replies with the right speaker and are more reliable on recordings that are not in English.
- An updated speaker labeling engine fixes a crash on some recordings.
- Timestamped and subtitle output keeps each word whole instead of splitting it across two cues.
- Speech cleanup runs in its own process, so a crash there keeps your recording and no longer closes the app.

## 0.19.1 - 2026-09-14

### Fixed

- Windows paste preserves text already left on the clipboard when insertion cannot be confirmed, avoiding a second clipboard write while the target app may still be reading it.
- Model downloads keep their progress and cancellation controls when you leave a page and return. Download, deletion, and cancellation errors are visible.
- Minimized startup stays minimized, and duplicate automatic login launches no longer open the control panel.
- Failed History cleanup keeps the error and confirmation visible and preserves the previous retention setting.

### Changed

- Agent Mode uses your normal dictation shortcut when enabled in settings. It starts disabled so existing settings cannot unexpectedly turn ordinary dictation into a submitted coding prompt.
- Windows paste diagnostics record bounded local timing and outcome metadata without dictated text.

## 0.19.0 - 2026-09-09

### Fixed

- Long Whisper dictations preserve their endings more reliably, including speech after long pauses. Recording and History checks passed with Turbo and Large on clips up to ten minutes.
- Local speech detection reduces invented closing phrases after breathing or silence while preserving quiet speech and intentionally spoken "thank you" phrases.
- A slow Windows clipboard read can no longer block the automatic paste shortcut. Text remains on the clipboard when insertion cannot be confirmed.
- Read Aloud recovers missing or shifted word highlights and skips code and other text that is not useful to speak.

### Changed

- AI Enhancement has a simpler setup, refreshed model choices, and a test area for comparing cleanup results. Local and cloud providers use the same cleanup instructions.
- AI Enhancement brings coding prompt controls and dictation cleanup together, with separate settings for each.
- Read Aloud is included with Starter. Its compact player stays in place as word highlighting changes.

## 0.18.0 - 2026-09-06

### Added

- Agent Mode turns a spoken draft into a clearer prompt through Claude Code, then pastes and submits it. It has its own hold key and daily allowance. Regular dictation continues to paste without submitting.
- Read Aloud follows individual words in compatible Windows apps and updates their position more frequently while scrolling. This requires the new local timestamp-enabled voice model download, about 326 MB. Existing voice choices are preserved.
- Read Aloud playback shortcuts can be changed. New installs use Ctrl+Alt+R to start reading, with separate controls for pause, resume, and sentence navigation.

### Changed

- Converse is included with Pro. Tester-only tools remain separate from paid Pro access.
- Dictation has its own page. Settings, AI Enhancement, Converse, and Action Engine show essential controls first, with advanced options available on demand.
- The overlay rests as a compact line, stays open during dragging, and returns to a visible display after monitor changes.
- Onboarding can continue while the GPU engine downloads, and microphone testing is requested once.

### Fixed

- Windows paste no longer waits indefinitely for an app's text inspection. Transcripts remain available when delivery cannot be confirmed.
- Windows CPU engine downloads include their required runtime libraries, and packaging rejects engines that cannot start.
- Microphone level bars recover when the audio context is suspended without restarting the recording.
- Cloud file transcription uses the selected language. Cancel also stops a local fallback, and completed transcripts stay available if History is slow or fails to save.
- Copy success appears only after copying succeeds. Deletion asks for confirmation where needed and keeps text available when deletion fails.
- History explains when saving is disabled. Correction settings keep their saved values, and settings search opens collapsed options.
- Read Aloud matches copied bullet and numbered list items even when the source app exposes their markers differently.
- Build information identifies the running app, including when a development checkout differs from the installed release.

## 0.17.1 - 2026-09-05

### Changed

- Starter now includes 1,000 transcribed words per day instead of 5,000. In five months nobody but the developer ever reached the old limit, so it never told anyone where Pro begins. Existing installs move to the new limit on their next day; today's count is kept.

## 0.17.0 - 2026-09-04

### Added

- Converse can be talked to instead of typed at. With a session running the microphone stays open, each spoken turn is found by its own pauses, and speaking over a reply cuts it off. It never opens the microphone without a running session, and it never answers a permission question for you.
- Converse gives spoken progress notes while it works, queues what you say while it is busy and answers it next, and speaks its permission questions so you hear it is waiting even when you are away from the window.
- Read Aloud marks the sentence it is on where the text lives, in the source app, instead of repeating it in the overlay. Works in Notepad, Chrome and Edge, and follows the page when you scroll.
- The microphone picker sits beside the microphone permission, lists every input by name, says which one the next dictation will open, and has a Test button that listens for four seconds and tells you what it heard.
- The app tells you when a dictation was not pasted. A paste that fell back to the clipboard, a paste that only made it to History, and a total loss each get their own message, the last one carrying the text itself.
- A toast explains the slow first dictation after launch while the model loads, and a dictation that fails because no model is downloaded now offers a button straight to the right Settings tab.
- Groq gains Whisper Large v3 beside the turbo model, and the OpenAI list says which transcription model is current, which is superseded, and what each costs per minute.

### Changed

- One voice for the whole app. Read Aloud and Converse share the same voice setting, the voice list is grouped by accent with a preview on every row, and the letter grades are gone. The default voice is Lewis; anyone who already picked a voice keeps it.
- The overlay's rows are text-only capsules that float above the dictation button, with a live dot and a thin progress line instead of icons, dividers and counts. The Read Aloud player is the same size as every other row.
- Speech synthesis runs in its own low-priority process, so Read Aloud and Converse no longer make the rest of the machine stutter while they speak.
- The Starter limit message opens Settings on the Pro tab instead of whatever tab was last open.

### Fixed

- The dictation overlay opens when the app starts with your PC. Tray only and Minimized launches left you with the tray icon and no floating button until the first hotkey press.
- "Pause media while recording" really is off on Windows. The switch had been hidden but a saved preference could still pause and restart your video on every dictation.
- The Action Engine's Open Terminal starter template opens a terminal on Windows instead of failing silently.

## 0.16.1 - 2026-08-30

### Added

- Settings search. One box that looks through every setting in the app, not just the ones on the Settings page, and takes you to the row it found and marks it.
- If the app ever crashes, it now leaves a crash report in its own folder on your machine. Nothing is uploaded anywhere.

### Changed

- The app no longer opens on a white window. Its fonts are bundled instead of fetched from the internet on every launch, and the window waits for real content before it shows.
- Long recordings are now cut at a pause instead of at a fixed 60 seconds, so a word is never split across the seam.
- Two Settings sections that no user could ever reach have been removed. Everything in them already lives on the Dictionary and AI Enhancement pages.

### Fixed

- Silence is no longer transcribed. An open microphone with nobody talking used to come back as "Thank you", "Okay", or a subtitle credit, and those are now dropped instead of pasted.
- Your system volume comes back after dictation. A failed restore used to bake the turned-down level in as your real volume, so it walked down and stayed there.
- Correction Memory keeps Danish letters. Corrections containing æ, ø or å were silently dropped before.
- A lowercase compound you add to the custom dictionary now actually repairs a split word.
- Opening Settings no longer freezes the app for a second and a half.
- The Start Menu shortcut is only rewritten when it is actually stale, instead of on every launch.
- Waking a display no longer takes the overlay's global mouse hook down and back up six times over.
- Referral and creator discount codes work at checkout. They failed with a server error before.

## 0.16.0 - 2026-08-27

### Added

- Read Aloud. Select text anywhere, press the hotkey, and PrivateTranscribe reads it back to you in a voice that never leaves your machine. It has its own page, 28 voices you can listen to before you pick one, and a player in the overlay that shows the sentence it is on.
- You can steer a read while it happens, from the overlay or the keyboard. Ctrl+Alt+Space pauses and resumes, and Ctrl+Alt+left/right skip a sentence at a time.
- Converse. Hold a spoken conversation with an agent that can do real work on your machine. It has its own page and overlay, talking over it stops the speech straight away and tells the agent what it missed, and a conversation survives restarting the app.
- Other apps are turned down while Read Aloud speaks, then put back where you had them.

### Changed

- Read Aloud starts on the first clause instead of waiting for a whole sentence, and the engine warms up in advance, so the first press no longer stutters.
- Transcribing no longer overwrites your clipboard unless you ask it to.
- The Transcribe page takes its language from the languages you already said you speak.
- Voice Assistant now lives inside AI Enhancement instead of having its own page.
- Every overlay sits in one column under the dictation button rather than scattering across the screen.
- Read Aloud skips text that is not English and tells you, instead of garbling it.
- Reading aloud no longer takes the whole machine with it. Its threadpool is capped so everything else stays responsive.

### Fixed

- Start on boot works. The switch was stuck on, claiming the app would launch at login when nothing was actually registered, and every attempt to change it failed with a warning blaming security software. It now reads the real Windows startup entry, so it tells the truth and can be turned on and off.
- File transcription no longer crashes when you cancel it, and stops transcribing in the wrong language.
- A compound hotkey no longer misses the press when both keys land at the same instant.
- The Read Aloud hotkey always answers, including in the middle of a read.
- Tapping the dictation button over and over no longer walks your system volume down for good, and volumes come back even when a read never reports finishing.
- Exported settings now carry your agent name and your custom prompt.
- The firewall advice no longer points at a rule that does not cover the transcription engine.

## 0.15.0 - 2026-08-23

### Added

- You can now name every language you speak, instead of picking one. Whisper is held to that set, so a Danish sentence with English words in it stops being guessed as a different language halfway through.
- Local transcription now lets you choose how many CPU cores it uses, in Settings. It previously took four regardless of how many the machine had.
- The speed test now says how long a one-minute dictation actually takes, rather than only a multiplier.
- Prices are shown and charged in your own currency where Stripe supports it.

### Changed

- The custom dictionary is one flat list of terms. The three modes it had before did the same job three ways.
- Optional analytics now also cover transcription speed, the compute mode, and the configured language and model. Nobody is opted in by this: the disclosure changed, so everyone is asked again, and a previous "no" stays no. No audio, transcript text, filenames, window titles, or API keys are ever sent.
- CPU mode now really does keep the GPU out of it.
- Every locked beta feature says so once, on the control that is locked, and links to how to get access.
- The update notice moved from the title bar to the sidebar footer, right above the version marker, so the build you are running and the one waiting for you sit together.

### Fixed

- The spoken-language picker no longer clips its list, hides its control, or leaves you unable to remove the last language.
- Your first language is no longer forced onto every later dictation.
- History entries stop being cut mid-word long before the preview is full.
- Start on boot now refuses, and says why, when the app is running from a temporary folder that Windows will clean up. Before this it could leave a startup entry that showed an Electron error on every boot.

## 0.14.2 - 2026-08-15

### Changed

- Updates can now download only the parts that changed instead of the whole installer.

### Fixed

- A CUDA engine download that is already running is now shown as running, instead of offering to start it again.
- The app now says what happens to a CUDA download if you quit part way through it.

## 0.14.1 - 2026-08-15

### Added

- You can recover a lost license key yourself at privatetranscribe.com/license.

### Changed

- Voice call mute holds your mute key down for the whole dictation instead of pressing it over and over.
- Whisper models in the picker are sorted by size instead of internal order.
- A refunded license now loses Pro, as the refund policy always said it would.

### Fixed

- The CUDA engine download showed the wrong size.
- When Windows blocks the GPU engine the app says so, instead of blaming a driver update.

## 0.14.0 - 2026-08-13

### Added

- Windows installers and the app itself are now code signed, so Windows no longer says the publisher is unknown.
- Added voice call mute, which holds your voice app's push to mute key while you dictate so nobody on the call hears it. You can use a keyboard key or a mouse button.
- Added a language step to onboarding, so the app knows what you speak before it recommends a model.

### Changed

- The spoken language is detected once at the start of a recording and kept for the rest of it, instead of being guessed again on every segment.
- The AI now answers in the language you spoke.
- Accuracy figures in the model picker follow the language you actually dictate in.
- Raw dictation audio is no longer kept on disk after transcription.
- Transcript history limits are enforced strictly, and your streak survives turning history off.
- Correction memory asks for approval before it changes anything.
- Long dictations now split at a natural pause instead of on a timer.

### Fixed

- Long dictations no longer lose sections, and one failed chunk no longer takes the rest of the recording with it.
- Stopped the last half second of speech being cut off.
- Pasting on Windows now confirms the text actually landed before reporting success, and keeps the clipboard fallback when it cannot.
- Fixed tap and hold gestures being mistaken for each other.
- Development runs no longer add themselves to Windows startup.
- Fixed dropdown, theme and spacing inconsistencies across the app.

## 0.13.11 - 2026-08-09

### Fixed

- Ensured an active paid Pro license bypasses the Starter daily word limit in packaged production builds.
- Replaced the raw updater error in unsupported unpacked builds with a clear link to the official Windows installer.

## 0.13.10 - 2026-08-08

### Changed

- Separated stable paid Pro access from unfinished Beta features, which remain limited to approved testers.
- Simplified the active Pro license message around unlimited private dictation.

### Fixed

- Applied a newly activated Pro license immediately, including after the Starter daily word limit has already been reached.
- Prevented development previews from accidentally granting approved-tester access or masking a real paid license after activation.
- Preserved complete audio across long dictations and reduced truncated or hallucinated transcript endings.
- Restored reliable navigation between the dictation overlay and control panel.
- Kept transparent overlay regions click-through and removed repeated toast notifications.

## 0.13.9 - 2026-08-07

### Added

- Added OpenAI GPT Transcribe as a recommended cloud transcription model.

### Changed

- Hardened app navigation, model downloads, release credentials, and local API key storage.

### Fixed

- Fixed automatic pasting into Windows terminals such as Claude Code, which now use the terminal paste shortcut and get time to finish before the clipboard is restored.
- Fixed pasting when a dictation hotkey modifier is still held down, which previously turned the paste into a different shortcut and did nothing.
- Stopped antivirus warnings during auto-paste by dropping PowerShell from the Windows paste path entirely.
- Fixed the Transcribe language menu clipping near the bottom of the window.
- Fixed the misspelled PrivateTranscribe entry in the Windows Start Menu.

## 0.13.7 - 2026-07-27

### Added

- Added a tray toggle that suspends the dictation hotkey for the current session.
- Added a Settings control for changing product analytics consent at any time.

### Changed

- Constrained the pseudonymous analytics events to known values, removed duplicate emitters, and added a 12-month retention policy.

### Fixed

- Disabling PrivateTranscribe's startup entry in Windows Task Manager or Windows Settings is now respected: the app no longer re-enables it behind the user's back, and the startup setting in the app reflects the real Windows state.

## 0.13.6 - 2026-07-13

### Changed

- Replaced the Starter usage card's midnight reset label with a live countdown showing the hours and minutes until the daily allowance resets.

## 0.13.5 - 2026-07-13

### Added

- Added a Dashboard card showing Starter words used, words remaining, and when the daily allowance resets.

### Changed

- Pre-warmed the local transcription server when recording starts so it can load while the user is speaking.
- Improved overlay visibility handling so taskbar snapping, tray actions, and settings use one reliable hide/show state.
- Added a verified recovery workflow for publishing CUDA engine version metadata without rebuilding existing packages.

### Fixed

- Allowed slow local model cold starts up to 60 seconds without leaving failed startup attempts hanging indefinitely.

## 0.13.4 - 2026-07-10

### Changed

- Made CUDA engine installation, model cache migration, hardware detection, Parakeet model deletion, and audio file I/O non-blocking so startup and transcription flows stay responsive.

## 0.13.3 - 2026-07-09

### Fixed

- Renamed the production Settings `Developer` tab to `Data & Storage`.
- Removed the empty production-only `Diagnostics & Data` header when developer diagnostics are hidden.

## 0.13.2 - 2026-07-08

### Fixed

- Fixed packaged builds accidentally treating themselves like development builds, which unlocked Pro features without a valid license.
- Restored Pro surfaces in Settings to the website's purple Pro accent instead of green/mint status styling.

## 0.13.1 - 2026-07-05

### Added

- Published CUDA engine update path for v0.0.9 so newer GPU packages can be surfaced to installed apps.
- Added Starter daily word cap behavior with 5,000 private words per day.

### Changed

- Merged latest main changes into production for the next Windows release.

### Fixed

- Fixed overlay drag/taskbar snapping hardening and wake-from-sleep audio cleanup included from main.

## 0.13.0 - 2026-06-24

### Added

- Added manual tester approval flow with Discord Approve and Deny buttons so signup requests can be reviewed before access is granted.
- Added name and use-case fields to the tester signup form so applicants can introduce themselves and their intended use.
- Added license key delivery by email on approval so approved testers receive their Pro key automatically.

### Changed

- Reworked tester signup to send Discord approval requests immediately on form submission instead of requiring email confirmation first.
- Enriched Discord signup notifications with name, use case, OS, and source for better context.
- Aligned all email templates with the brand writing style and removed personal names from user-facing copy.

### Fixed

- Fixed Discord webhook buttons not appearing by enabling component support on the webhook payload.
- Fixed email send failures being silently swallowed instead of reported in the approval flow.
- Fixed taskbar snap defaulting to off on fresh installs.

## 0.12.2 - 2026-06-23

### Added

- Added screenshot attachments to in-app feedback so testers can paste or add images.
- Added Discord forwarding with screenshot links and image previews so feedback arrives in one place.
- Added paste-to-attach (Ctrl+V) in the feedback dialog for faster screenshot sharing.

### Changed

- Differentiated Discord feedback category colors so feature ideas and general feedback no longer look the same.
- Reduced GitHub Actions artifact retention to avoid hitting storage limits.
- Feedback now always includes app version and system info with a clear privacy notice instead of an opt-in checkbox.

## 0.12.1 - 2026-06-22

### Fixed

- Improved Windows uninstall cleanup so manual uninstall can remove app data and model caches without affecting updater installs.
- Prevented uninstall cleanup prompts from appearing during app updates or silent uninstalls.

## 0.12.0 - 2026-06-22

### Added

- Added dictionary modes so words can be saved as hints, exact spelling repairs, or higher-priority terms.
- Added correction-memory improvements that keep learned repairs focused on useful word-level corrections.
- Added reusable PrivateTranscribe email templates for early access and license emails.

### Changed

- Merged correction memory into the dictionary page so vocabulary and learned fixes live together.
- Improved dictionary mode explanations, dropdown styling, chip hover states, and selected-item colors to match the app theme.
- Aligned app, website, and email copy with the current writing style.

### Fixed

- Enforced Pro licensing in production builds so development preview overrides cannot unlock paid features.
- Validated Whisper model files before use so broken or partial model downloads are not treated as ready.
- Uploaded Windows updater blockmaps before release metadata so updater artifacts are complete.
- Hardened email backgrounds and logo rendering for desktop and Android mail clients.

## 0.11.4 - 2026-06-17

### Fixed

- Prepared a new Windows build version after the unsigned local installer build fix.

## 0.11.3 - 2026-06-16

### Fixed

- Fixed local Windows installer builds without code-signing privileges by disabling electron-builder's signing/editing step while keeping the existing after-pack metadata update for the app executable.

## 0.11.2 - 2026-06-16

### Fixed

- Fixed Windows installer builds with electron-builder 26.8.1 by removing the unsupported signing option that stopped configuration validation.

## 0.11.1 - 2026-06-15

### Added

- Added the startup-at-login choice to onboarding so new users can decide during first setup.

### Fixed

- Restored Windows executable resource editing so packaged installer builds embed the PrivateTranscribe icon while still skipping code signing.

## 0.11.0 - 2026-06-14

### Added

- Support for long-running dictation sessions, including stronger recorder handling for longer speech input.
- A PrivateTranscribe design taste guide to keep future UI changes calm, private, and product-specific.

### Changed

- Improved dashboard layout, setup summary, responsive stat pills, and microphone configuration presentation.
- Simplified the tester feedback submission flow and aligned feedback categories with the backend.
- Clarified startup and dictation setup copy so first-time setup is easier to understand.

### Fixed

- Hardened dictation finalization to reduce race conditions and prevent losing the tail end of longer dictations.
- Restored the overlay microphone visualizer after system wake/resume scenarios.
- Prevented dashboard WPM values from overflowing in narrow layouts.

## 0.10.5 - 2026-06-11

### Added

- Structured tester feedback categories and quick templates for clearer launch reports.
- Opt-in transcription text diagnostics for developer testing (`debugTranscriptionText`) so raw, normalized, and final transcription output can be compared without hardcoded word repairs.

### Changed

- Clarified transcription settings copy: spoken language and output language are now easier to understand.
- High-VRAM NVIDIA CUDA systems (16GB+ VRAM) now recommend Whisper Large for better local transcription accuracy.

### Fixed

- Developer auto-start registration now passes the correct launch arguments.
- Stale hidden translation settings are ignored when translation is unsupported by the selected local model or auto-detect mode.
- First-open diagnostics are deferred so they do not interfere with startup/settings initialization.
