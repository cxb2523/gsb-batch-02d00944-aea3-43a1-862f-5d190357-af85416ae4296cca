// Shared browser side of the WebToolPlugins autoload.
// Included in both the Develop and the Release web templates.
var WebToolPlugins = {
    _stringVariables: {},

    _SetStringVariable: function(variableName, variableValue) {
        // Keep the legacy behavior of exposing variables on window,
        // since debug-console.js reads e.g. godotVersion from there.
        window[variableName] = variableValue;
        this._stringVariables[variableName] = variableValue;
        this._RefreshInfoPanelVariables();
    },

    _SetInfoPanelVisible: function(visible) {
        // The Develop template's debug console provides its own implementation.
        if (typeof setInfoPanelVisible !== 'undefined') {
            setInfoPanelVisible(visible);
            return;
        }
        var infoPanel = this._GetInfoPanel(visible);
        if (infoPanel != null) {
            infoPanel.style.visibility = visible ? 'visible' : 'hidden';
        }
    },

    _AddTimeTrackingEvent: function(eventName) {
        if (typeof godotTimeTrackers == 'undefined') {
            godotTimeTrackers = new Map();
        }

        const currentTime = performance.now();
        godotTimeTrackers.set(eventName, currentTime);

        if (typeof onAddTimeTracker !== 'undefined') {
            onAddTimeTracker(eventName);
        }

        var currentTimeRounded = currentTime.toFixed(2);
        console.log('Time tracker event ' + eventName + ': ' + currentTimeRounded + 'ms');
    },

    _AddFpsTrackingEvent: function(fps) {
        if (typeof onFpsTrackingEvent !== 'undefined') {
            onFpsTrackingEvent(fps);
        }
    },

    // --- Info panel rendering (self contained for the Release template) ---

    _GetInfoPanel: function(createIfMissing) {
        var infoPanel = document.getElementById('infoPanel');
        if (infoPanel != null || createIfMissing === false) {
            return infoPanel;
        }

        infoPanel = document.createElement('div');
        infoPanel.id = 'infoPanel';
        document.body.appendChild(infoPanel);

        var infoHeader = document.createElement('h3');
        if (typeof godotVersion !== 'undefined' &&
            typeof applicationVersion !== 'undefined' &&
            typeof webGlVersion !== 'undefined') {
            // Set by WebToolPlugins from Godot
            infoHeader.textContent = 'Godot ' + godotVersion + '@' + applicationVersion + ' (' + webGlVersion + ')';
        } else {
            infoHeader.textContent = 'Godot InfoPanel';
        }
        infoPanel.appendChild(infoHeader);
        return infoPanel;
    },

    _GetOrCreateInfoEntry: function(id) {
        var infoPanel = this._GetInfoPanel(true);
        var entry = infoPanel.querySelector(':scope > #' + id);
        if (entry == null) {
            entry = document.createElement('div');
            entry.id = id;
            infoPanel.appendChild(entry);
        }
        return entry;
    },

    // Renders the engine state variables pushed from Godot (paused,
    // timeScale, gameState, ...). Unknown variables are ignored.
    _RefreshInfoPanelVariables: function() {
        if (document.readyState === 'loading') {
            var self = this;
            document.addEventListener('DOMContentLoaded', function() {
                self._RefreshInfoPanelVariables();
            }, { once: true });
            return;
        }

        var variables = this._stringVariables;
        if (Object.prototype.hasOwnProperty.call(variables, 'gameState') ||
            Object.prototype.hasOwnProperty.call(variables, 'paused')) {
            var stateEntry = this._GetOrCreateInfoEntry('gameStateEntry');
            var paused = variables.paused === 'true';
            stateEntry.textContent = 'State: ' + (
                Object.prototype.hasOwnProperty.call(variables, 'gameState')
                    ? variables.gameState
                    : (paused ? 'Paused' : 'Running')
            );
            stateEntry.className = paused ? 'paused' : 'running';
        }

        if (Object.prototype.hasOwnProperty.call(variables, 'timeScale')) {
            var timeScaleEntry = this._GetOrCreateInfoEntry('timeScaleEntry');
            timeScaleEntry.textContent = 'Time scale: ' + variables.timeScale;
        }
    }
};

// Make these functions available to Godot
if (typeof window !== 'undefined') {
    window.WebToolPlugins = WebToolPlugins;
}
