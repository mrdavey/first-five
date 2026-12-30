import './type.css';
import './styles.css';
import { mountController } from './mount.tsx';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root container in index.html.');
}

mountController(container);
