// Deploy verification test: comment-only change to confirm the GitHub Actions functions deploy goes green after the iam.serviceAccounts.actAs IAM fix.
const { app, dev, functions } = require("./setup");

// app routes
require("./Routes/Controllers/Auth");
require("./Routes/Controllers/Containers");
require("./Routes/Controllers/Items");
require("./Routes/Controllers/Users");
require("./Routes/Controllers/Ai");
require("./Routes/Controllers/Lots");
require("./Routes/Controllers/Areas");
require("./Routes/Controllers/Images");
require("./Routes/Controllers/Mcp");

// require("./Routes/CopyFromDev");

// dev routes
require("./DevRoutes/Controllers/Auth");
require("./DevRoutes/Controllers/Containers");
require("./DevRoutes/Controllers/Items");
require("./DevRoutes/Controllers/Users");

// Export the main app
exports.app = functions.https.onRequest(app);

// Export the dev version
exports.dev = functions.https.onRequest(dev);
