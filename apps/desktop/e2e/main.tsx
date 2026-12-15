import { mountApp } from '../src/mountApp';
import { CoreClient } from '../src/rpc/client';
import { HttpBridgeTransport } from './http-bridge-transport';

mountApp(undefined, new CoreClient(new HttpBridgeTransport()));
