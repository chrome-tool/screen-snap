import { CONFIG, RUNTIME } from "./config.js";
import { sendMessageWithTimeout } from "./utils.js";

console.log("Background service worker started");

// Prevent concurrent window opening operations
let isOpeningWindow = false;
// Track the current launcher window ID
let launcherWindowId = null;

chrome.runtime.onInstalled.addListener(() => {
  void restoreState();
  void setupContextMenu();
});

chrome.runtime.onStartup.addListener(() => {
  void restoreState();
});

chrome.action.onClicked.addListener(() => {
  void openRecorderWindow();
});

/**
 * Listen for window closed events to clean up launcher window tracking
 */
chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === launcherWindowId) {
    console.log(`Launcher window closed (ID: ${windowId}), clearing tracker`);
    launcherWindowId = null;
  }
});

/**
 * Setup context menu for quick recording control
 * @returns {Promise<void>}
 */
async function setupContextMenu() {
  try {
    await chrome.contextMenus.removeAll();

    chrome.contextMenus.create({
      id: "toggle-recording",
      title: "🎬 Start Recording",
      contexts: ["all"],
    });
  } catch (error) {
    console.error("Failed to setup context menu:", error);
  }
}

/**
 * Handle keyboard shortcuts
 */
chrome.commands.onCommand.addListener((command) => {
  if (command === "toggle-recording") {
    void toggleRecording();
  }
});

/**
 * Handle context menu clicks
 */
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "toggle-recording") {
    void toggleRecording();
  }
});

/**
 * Toggle recording on/off without popup
 * Triggered by keyboard shortcut or context menu
 * @returns {Promise<void>}
 */
async function toggleRecording() {
  try {
    if (RUNTIME.isRecording) {
      const result = await stopRecording();
      const duration = result?.duration || 0;
      console.log(`Recording stopped (duration: ${duration}s)`);

      // Notify popup/launcher if it's open
      try {
        await chrome.runtime
          .sendMessage({
            action: "recording-stopped",
            duration,
          })
          .catch(() => {
            // Popup not open, that's ok
          });
      } catch (e) {
        // Ignore - popup might not be open
      }
    } else {
      // Load user preferences from storage
      let preferences = {};
      try {
        const result = await chrome.storage.local.get(CONFIG.PREFERENCES_KEY);
        preferences = result[CONFIG.PREFERENCES_KEY] || {};
      } catch (e) {
        console.warn("Failed to load preferences:", e);
      }

      const recordingOptions = {
        format: preferences.format || CONFIG.DEFAULT_FORMAT,
        quality: preferences.quality || CONFIG.DEFAULT_QUALITY,
        fps: preferences.fps || CONFIG.DEFAULT_FPS,
      };

      console.log("Starting recording with preferences:", recordingOptions);
      const result = await startRecording(recordingOptions);

      if (result?.success) {
        console.log("Recording started by hotkey/menu");

        // Notify popup/launcher if it's open
        try {
          await chrome.runtime
            .sendMessage({
              action: "recording-started",
            })
            .catch(() => {});
        } catch (e) {
          // Ignore - popup might not be open
        }
      } else {
        console.warn("Failed to start recording:", result?.error);
      }
    }
  } catch (error) {
    console.error("Toggle recording error:", error);
  }
}

/**
 * Message handler for recording control actions
 * @typedef {Object} MessageHandler
 * @property {Function} handler - Handler function
 * @property {boolean} requiresResponse - Whether handler needs response
 */

/** @type {Object<string, MessageHandler>} */
const messageHandlers = {
  "start-recording": {
    handler: startRecording,
    requiresResponse: true,
  },
  "stop-recording": {
    handler: stopRecording,
    requiresResponse: true,
  },
  "get-status": {
    handler: getStatus,
    requiresResponse: true,
  },
  "reset-state": {
    handler: resetState,
    requiresResponse: true,
  },
  "recording-started": {
    handler: handleRecordingStarted,
    requiresResponse: true,
  },
  "recording-stopped": {
    handler: handleRecordingStopped,
    requiresResponse: true,
  },
  "recording-error": {
    handler: handleRecordingError,
    requiresResponse: true,
  },
  "get-preferences": {
    handler: getPreferences,
    requiresResponse: true,
  },
  "save-preferences": {
    handler: savePreferences,
    requiresResponse: true,
  },
};

/**
 * Listen for special messages from offscreen document
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Handle recording completion from offscreen (e.g., user clicked "Stop share")
  if (message.action === "recording-completed") {
    console.log("Recording completed (stream ended or finalized)");

    // Ensure recording state is marked as false
    if (RUNTIME.isRecording) {
      void setRecordingState(false);
    }

    // Notify popup to stop timer
    try {
      chrome.runtime
        .sendMessage({
          action: "recording-stopped",
          duration: RUNTIME.recordingStartedAt
            ? Math.floor((Date.now() - RUNTIME.recordingStartedAt) / 1000)
            : 0,
        })
        .catch(() => {});
    } catch (e) {
      // Popup might not be open
    }

    return true; // Prevent other listeners from handling this message
  }
  return false; // Allow other listeners to handle other messages
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log("Background received:", message.action);

  const handler = messageHandlers[message.action];
  if (!handler) {
    console.warn("Unknown message action:", message.action);
    return false;
  }

  if (handler.requiresResponse) {
    Promise.resolve(handler.handler(message))
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error("Handler error:", error);
        sendResponse({
          success: false,
          error: error.message || "Handler error",
        });
      });
    return true;
  }
  return true;
});

/**
 * Restores the recording state from storage
 * @returns {Promise<void>}
 */
async function restoreState() {
  const result = await chrome.storage.local.get(CONFIG.STORAGE_KEY);
  RUNTIME.isRecording = Boolean(result[CONFIG.STORAGE_KEY]?.isRecording);
  RUNTIME.recordingStartedAt =
    result[CONFIG.STORAGE_KEY]?.recordingStartedAt || null;
  await updateBadge();
}

/**
 * Opens or focuses the recorder window
 * @returns {Promise<void>}
 */
/**
 * Opens or focuses the launcher window
 * Checks if launcher already exists and focuses it, otherwise creates a new one
 * @returns {Promise<void>}
 */
async function openRecorderWindow() {
  // Prevent concurrent window opening (quick double clicks)
  if (isOpeningWindow) {
    console.log(
      "Window opening already in progress, ignoring duplicate request",
    );
    return;
  }

  isOpeningWindow = true;

  try {
    // First, check if we have a saved launcher window ID and if it's still valid
    if (launcherWindowId !== null) {
      try {
        const window = await chrome.windows.get(launcherWindowId);
        if (window) {
          console.log(
            `Launcher window still exists (ID: ${launcherWindowId}), focusing it`,
          );
          await chrome.windows.update(launcherWindowId, {
            focused: true,
            state: "normal",
          });
          console.log("Successfully focused existing launcher window");
          return;
        }
      } catch (error) {
        console.log(
          `Saved window ID ${launcherWindowId} is no longer valid:`,
          error.message,
        );
        launcherWindowId = null;
      }
    }

    // If we don't have a valid saved ID, search through all windows
    console.log("Searching for launcher window in all open windows...");
    const allWindows = await chrome.windows.getAll({ populate: true });

    console.log(`Checking ${allWindows.length} windows for launcher...`);

    let existingLauncher = null;
    for (const win of allWindows) {
      if (win.type === "popup" && win.tabs && win.tabs.length > 0) {
        const hasLauncher = win.tabs.some((tab) => {
          if (!tab.url) return false;
          const isLauncherTab = tab.url.includes("launcher.html");
          if (isLauncherTab) {
            console.log(`Found launcher in tab: ${tab.url}`);
          }
          return isLauncherTab;
        });

        if (hasLauncher) {
          existingLauncher = win;
          console.log(
            `Found existing launcher window (ID: ${existingLauncher.id})`,
          );
          break;
        }
      }
    }

    if (existingLauncher) {
      console.log(
        `Focusing existing launcher window (ID: ${existingLauncher.id})`,
      );
      launcherWindowId = existingLauncher.id;
      await chrome.windows.update(existingLauncher.id, {
        focused: true,
        state: "normal",
      });
      console.log("Successfully focused existing launcher");
      return;
    }

    // No existing launcher found, create a new one
    console.log("No launcher window found, creating new one...");
    const newWindow = await chrome.windows.create({
      url: chrome.runtime.getURL("launcher.html"),
      type: "popup",
      width: 520,
      height: 620,
      focused: true,
      state: "normal",
    });

    if (newWindow && newWindow.id) {
      launcherWindowId = newWindow.id;
      console.log(`Created new launcher window (ID: ${newWindow.id})`);
    } else {
      console.error("Failed to get window ID from created window");
    }
  } catch (error) {
    console.error("Failed to open/focus launcher window:", error);
  } finally {
    isOpeningWindow = false;
  }
}

/**
 * Sets the recording state in memory and storage
 * @param {boolean} value - Recording state
 * @param {number} startedAt - Recording start timestamp
 * @returns {Promise<void>}
 */
async function setRecordingState(value, startedAt = null) {
  RUNTIME.isRecording = Boolean(value);
  RUNTIME.recordingStartedAt = value
    ? (startedAt ?? RUNTIME.recordingStartedAt ?? Date.now())
    : null;
  await chrome.storage.local.set({
    [CONFIG.STORAGE_KEY]: {
      isRecording: RUNTIME.isRecording,
      recordingStartedAt: RUNTIME.recordingStartedAt,
    },
  });
  await updateBadge();
}

/**
 * Updates the extension icon badge
 * @returns {Promise<void>}
 */
async function updateBadge() {
  if (RUNTIME.isRecording) {
    await chrome.action.setBadgeText({ text: "●" });
    await chrome.action.setBadgeBackgroundColor({ color: "#FF0000" });
  } else {
    await chrome.action.setBadgeText({ text: "" });
  }
}

/**
 * Ensures offscreen document is available
 * @returns {Promise<void>}
 * @throws {Error} If offscreen document cannot be created
 */
async function ensureOffscreen() {
  try {
    const hasDocument = await chrome.offscreen.hasDocument();
    if (!hasDocument) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["BLOBS"],
        justification: "Record the screen while the popup is closed.",
      });
    }
  } catch (error) {
    console.error("Failed to ensure offscreen document:", error);
    throw new Error(CONFIG.ERRORS.OFFSCREEN_UNAVAILABLE);
  }
}

/**
 * Starts recording
 * @param {Object} message - Message object
 * @returns {Promise<Object>} Result object
 */
async function startRecording(message = {}) {
  if (RUNTIME.isRecording) {
    return { success: false, error: CONFIG.ERRORS.ALREADY_RECORDING };
  }

  try {
    await ensureOffscreen();
    await new Promise((resolve) => setTimeout(resolve, CONFIG.DELAY_MS));

    const response = await sendMessageWithTimeout(
      {
        action: "start-recording",
        source: "background",
        format: message.format,
        quality: message.quality,
        fps: message.fps,
      },
      CONFIG.MESSAGE_TIMEOUT_MS,
    );

    if (response && response.success) {
      await setRecordingState(true, Date.now());
      return { success: true };
    } else {
      await setRecordingState(false);
      return {
        success: false,
        error: response?.error || CONFIG.ERRORS.FAILED_START,
      };
    }
  } catch (error) {
    console.error("Start recording failed:", error);
    await setRecordingState(false);
    return {
      success: false,
      error: error.message || CONFIG.ERRORS.FAILED_START,
    };
  }
}

/**
 * Stops recording
 * @param {Object} message - Message object
 * @returns {Promise<Object>} Result object
 */
async function stopRecording(message = {}) {
  if (!RUNTIME.isRecording) {
    await setRecordingState(false);
    return { success: true, duration: 0 };
  }

  try {
    await new Promise((resolve) => setTimeout(resolve, CONFIG.DELAY_MS));

    const response = await sendMessageWithTimeout(
      { action: "stop-recording", source: "background" },
      CONFIG.MESSAGE_TIMEOUT_MS,
    );

    if (response && response.success) {
      await setRecordingState(false);
      return { success: true, duration: response.duration || 0 };
    } else {
      await setRecordingState(false);
      return {
        success: false,
        error: response?.error || CONFIG.ERRORS.FAILED_STOP,
      };
    }
  } catch (error) {
    console.error("Stop recording failed:", error);
    await setRecordingState(false);
    return { success: true, duration: 0 };
  }
}

/**
 * Gets current recording status
 * @returns {Promise<Object>} Status object
 */
async function getStatus() {
  return {
    isRecording: RUNTIME.isRecording,
    startedAt: RUNTIME.recordingStartedAt,
  };
}

/**
 * Resets recording state
 * @returns {Promise<Object>} Result object
 */
async function resetState() {
  try {
    await sendMessageWithTimeout(
      { action: "stop-recording", source: "background" },
      CONFIG.MESSAGE_TIMEOUT_MS,
    ).catch(() => {
      console.warn("Reset stop message failed");
    });
  } catch (error) {
    console.warn("Reset error:", error);
  }
  await setRecordingState(false);
  return { success: true };
}

/**
 * Handles recording started event
 * @returns {Promise<Object>} Result object
 */
async function handleRecordingStarted() {
  await setRecordingState(true);
  return { success: true };
}

/**
 * Handles recording stopped event
 * @returns {Promise<Object>} Result object
 */
async function handleRecordingStopped() {
  await setRecordingState(false);
  return { success: true };
}

/**
 * Handles recording error event
 * @param {Object} message - Error message object
 * @returns {Promise<Object>} Result object
 */
async function handleRecordingError(message = {}) {
  await setRecordingState(false);
  return { success: false, error: message.error || "Recorder error" };
}

/**
 * Gets user preferences
 * @returns {Promise<Object>} Preferences object
 */
async function getPreferences() {
  const result = await chrome.storage.local.get(CONFIG.PREFERENCES_KEY);
  return (
    result[CONFIG.PREFERENCES_KEY] || {
      format: CONFIG.DEFAULT_FORMAT,
      quality: CONFIG.DEFAULT_QUALITY,
      fps: CONFIG.DEFAULT_FPS,
    }
  );
}

/**
 * Saves user preferences
 * @param {Object} message - Message containing preferences
 * @returns {Promise<Object>} Result object
 */
async function savePreferences(message = {}) {
  const prefs = {
    format: message.format || CONFIG.DEFAULT_FORMAT,
    quality: message.quality || CONFIG.DEFAULT_QUALITY,
    fps: message.fps || CONFIG.DEFAULT_FPS,
  };
  await chrome.storage.local.set({ [CONFIG.PREFERENCES_KEY]: prefs });
  RUNTIME.userPreferences = prefs;
  return { success: true };
}

void restoreState();


const SITE_URL = "https://chrome-tool.github.io/";
const EXT_SLUG = "screensnap";

function isFeatureUpdate(previousVersion) {
  const minor = (v) => (v || "").split(".").slice(0, 2).join(".");
  return minor(previousVersion) !== minor(chrome.runtime.getManifest().version);
}

function siteUrl(path, campaign) {
  const url = new URL(path, SITE_URL);
  url.searchParams.set("utm_source", "extension");
  url.searchParams.set("utm_medium", EXT_SLUG);
  url.searchParams.set("utm_campaign", campaign);
  url.searchParams.set("lang", chrome.i18n.getUILanguage());
  return url.href;
}

chrome.runtime.setUninstallURL(siteUrl("uninstall/", "uninstall"));

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === chrome.runtime.OnInstalledReason.INSTALL) {
    chrome.tabs.create({ url: siteUrl("welcome/", "install") });
  } else if (details.reason === chrome.runtime.OnInstalledReason.UPDATE && isFeatureUpdate(details.previousVersion)) {
    chrome.tabs.create({ url: siteUrl("changelog/", "update") });
  }
});
