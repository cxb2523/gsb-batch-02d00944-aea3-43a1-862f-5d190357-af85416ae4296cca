/*
 * Headless acceptance runner for Windows JScript (cscript).
 *
 * Usage (Git Bash):
 *   /c/Windows/System32/cscript.exe //E:jscript //Nologo tests/run-jscript.js
 * Usage (cmd):
 *   cscript //E:jscript //Nologo tests\run-jscript.js
 *
 * It loads the REAL production sources (same order as index.html) and runs the
 * scenarios from acceptance-tests.js against deterministic fakes. Exit code is
 * 0 when every check passes, 1 otherwise.
 *
 * Scope note: JScript keeps `var` declarations local to eval/Function scopes,
 * unlike a browser <script> tag. We therefore pre-declare every global name on
 * the global object; bare assignments inside the Function-loaded sources then
 * resolve to those globals in both engines.
 */

// --- ES5 shims required by the modern source under the ES3 JScript engine ---
if (!Array.prototype.indexOf) {
  Array.prototype.indexOf = function (item, from) {
    var start = from || 0;
    for (var i = start; i < this.length; i++) {
      if (this[i] === item) {
        return i;
      }
    }
    return -1;
  };
}
if (!Array.prototype.slice) {
  Array.prototype.slice = function (start, end) {
    var out = [];
    var stop = typeof end === 'undefined' ? this.length : end;
    for (var j = start || 0; j < stop; j++) {
      out.push(this[j]);
    }
    return out;
  };
}
if (!Object.create) {
  Object.create = function (proto) {
    function F() {}
    F.prototype = proto;
    return new F();
  };
}

var G = this; // global object

var fso = new ActiveXObject('Scripting.FileSystemObject');

function scriptDir() {
  return fso.GetParentFolderName(WScript.ScriptFullName);
}
function repoRoot() {
  return fso.GetParentFolderName(scriptDir());
}

function readFile(relativePath) {
  var full = fso.BuildPath(repoRoot(), relativePath);
  // ADODB.Stream reads UTF-8 reliably; OpenTextFile would mis-decode it.
  var stream = new ActiveXObject('ADODB.Stream');
  stream.Type = 2; // text
  stream.Charset = 'utf-8';
  stream.Open();
  stream.LoadFromFile(full);
  var content = stream.ReadText();
  stream.Close();
  // JScript chokes on a leading UTF-8 BOM if one is ever present.
  if (content.charCodeAt(0) === 0xFEFF) {
    content = content.substring(1);
  }
  return content;
}

// Top-level `var X =` declarations in the production sources. Only these are
// rewritten (they always start at column 0); `var` statements nested inside
// functions are indented and therefore never match.
var TOP_LEVEL_VARS = {
  'js/Ball.js': ['Ball'],
  'js/WhiteBall.js': ['WhiteBall'],
  'js/Game.js': ['Game'],
  'js/EightBallGame.js': ['EightBallGame'],
  'tests/acceptance-core.js': ['globalScope'],
  'tests/acceptance-tests.js': ['globalScope']
};

function loadSource(relativePath) {
  var code = readFile(relativePath);
  var names = TOP_LEVEL_VARS[relativePath] || [];
  for (var i = 0; i < names.length; i++) {
    // "var Name =" at start of a line -> bare global assignment "Name ="
    var re = new RegExp('^var ' + names[i] + ' =', 'm');
    code = code.replace(re, names[i] + ' =');
  }
  try {
    // Parent scope is the global object, so the rewritten bare assignments
    // land on the pre-declared globals; prototypes mutate shared constructors.
    var runner = new Function(code);
    runner.call(G);
  } catch (e) {
    WScript.Echo('ERROR while loading ' + relativePath + ': ' +
                 (e.message || e.toString()));
    throw e;
  }
}

// --- Pre-declare every global name the sources/tests introduce --------------
G.THREE = undefined;
G.CANNON = undefined;
G.scene = undefined;
G.world = undefined;
G.controls = undefined;
G.gui = undefined;
G.game = undefined;
G.eightballgame = undefined;
G.debug = false;
G.Table = undefined;
G.textureLoader = undefined;
G.setTimeout = undefined;
G.setInterval = undefined;
G.clearTimeout = undefined;
G.clearInterval = undefined;
G.Ball = undefined;
G.WhiteBall = undefined;
G.Game = undefined;
G.EightBallGame = undefined;
G.Acceptance = undefined;
G.AcceptanceTests = undefined;

// --- Test infrastructure (defines the Acceptance namespace) -----------------
loadSource('tests/acceptance-core.js');

// Install the deterministic clock + stubs before the game sources run.
var bootHarness = new G.Acceptance.Harness();

// --- Real production sources, in index.html order ---------------------------
loadSource('js/Ball.js');
loadSource('js/WhiteBall.js');
loadSource('js/Game.js');
loadSource('js/EightBallGame.js');

// --- Scenarios, then run -----------------------------------------------------
loadSource('tests/acceptance-tests.js');
var allPassed = G.AcceptanceTests.runAll();

WScript.Quit(allPassed ? 0 : 1);
