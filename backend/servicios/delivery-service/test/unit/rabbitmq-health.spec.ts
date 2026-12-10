import amqp from 'amqplib';
import { createLogger, RabbitMqClient } from '@ulexpress/shared';

jest.mock('amqplib', () => ({ __esModule: true, default: { connect: jest.fn() } }));
const connect = amqp.connect as unknown as jest.Mock;

const fakeConnection = () => ({
  on: jest.fn(),
  close: jest.fn().mockResolvedValue(undefined),
  createConfirmChannel: jest.fn().mockResolvedValue({ assertExchange: jest.fn().mockResolvedValue(undefined) }),
});

// Tras reiniciar la máquina, los servicios pueden arrancar antes que RabbitMQ. /health/ready debe
// recuperarse solo, sin reiniciar el contenedor ni esperar a publicar un evento.
describe('RabbitMqClient.ensureConnected (health check)', () => {
  const logger = createLogger('test');
  beforeEach(() => connect.mockReset());

  it('reintenta la conexión: false mientras RabbitMQ no acepta, true cuando ya acepta', async () => {
    const client = new RabbitMqClient('amqp://x', 'ex', logger);
    connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(client.connect()).rejects.toThrow('ECONNREFUSED');
    connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect(await client.ensureConnected()).toBe(false);

    connect.mockResolvedValueOnce(fakeConnection());
    expect(await client.ensureConnected()).toBe(true);
    expect(client.isConnected()).toBe(true);
    expect(await client.ensureConnected()).toBe(true);
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it('llamadas simultáneas comparten un solo intento de conexión', async () => {
    const client = new RabbitMqClient('amqp://x', 'ex', logger);
    connect.mockResolvedValue(fakeConnection());
    const results = await Promise.all([client.ensureConnected(), client.ensureConnected(), client.connect()]);
    expect(results.slice(0, 2)).toEqual([true, true]);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
