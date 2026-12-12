import {receiverConfig} from '../src/deferred-link.mjs';
import {startReceiver} from '../src/deferred-server.mjs';
const config = await receiverConfig();
if (!config) throw new Error('Configure the local Code Doctor receiver first.');
await startReceiver(config);
