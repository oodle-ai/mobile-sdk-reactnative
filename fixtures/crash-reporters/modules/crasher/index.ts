import { requireNativeModule } from 'expo';
export default requireNativeModule<{ crash(kind: string): void; block(ms: number): void }>('Crasher');
