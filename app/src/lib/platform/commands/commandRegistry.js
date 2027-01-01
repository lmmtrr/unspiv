import { Emitter } from '../event/emitter.js';
import { toDisposable } from '../lifecycle/disposable.js';

class CommandRegistry {
  #commands = new Map();
  #onDidRegister = new Emitter();
  onDidRegisterCommand = this.#onDidRegister.event;

  registerCommand(descriptor) {
    if (!descriptor?.id || typeof descriptor.handler !== 'function') {
      throw new Error('registerCommand: id と handler は必須です');
    }
    if (this.#commands.has(descriptor.id)) {
      console.warn(`[commands] コマンド '${descriptor.id}' は上書き登録されました`);
    }
    this.#commands.set(descriptor.id, descriptor);
    this.#onDidRegister.fire(descriptor.id);
    return toDisposable(() => {
      if (this.#commands.get(descriptor.id) === descriptor) {
        this.#commands.delete(descriptor.id);
      }
    });
  }

  async executeCommand(id, ...args) {
    const command = this.#commands.get(id);
    if (!command) {
      console.warn(`[commands] 未登録のコマンド: '${id}'`);
      return undefined;
    }
    return command.handler(...args);
  }

  getCommand(id) {
    return this.#commands.get(id);
  }

  getCommands() {
    return [...this.#commands.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }
}

export const commandRegistry = new CommandRegistry();

export const executeCommand = (id, ...args) => commandRegistry.executeCommand(id, ...args);
