"""Small task-specific networks: eight observed steps -> next-step east/north.

Families match workload forecasting; weights and task heads do not. PatchTST
uses one shared patch encoder independently on each of the six input channels,
then a joint two-coordinate regression head. This is a short-history adaptation,
not the paper's long-horizon benchmark architecture or pretrained weights.
"""

FAMILIES = ('LSTM', 'TCN', 'GRU', 'PatchTST')


def make_gru(tf):
    layers = tf.keras.layers
    inputs = layers.Input((8, 6))
    value = layers.GRU(32)(inputs)
    value = layers.Dense(16, activation='relu')(value)
    model = tf.keras.Model(inputs, layers.Dense(2)(value), name='mobility_gru_v1')
    model.compile(optimizer=tf.keras.optimizers.Adam(learning_rate=.001, clipnorm=1.),
                  loss='mse', jit_compile=False)
    return model


def make_patchtst(tf):
    layers, ops = tf.keras.layers, tf.keras.ops
    # Each channel is encoded with the SAME submodel. No mixing across channels
    # occurs until the task head; batch elements are never folded into channels.
    channel = layers.Input((8, 1))
    value = layers.Conv1D(16, 4, strides=2, padding='valid', name='patch_projection')(channel)
    positions = ops.zeros_like(value[:, :, 0], dtype='int32') + ops.arange(3)
    position = layers.Embedding(3, 16, name='position_embedding')(positions)
    value = layers.Add()([value, position])
    for i in range(2):
        attention = layers.MultiHeadAttention(num_heads=2, key_dim=8, attention_axes=(1,))(value, value)
        value = layers.LayerNormalization(epsilon=1e-5)(layers.Add()([value, attention]))
        feed = layers.Dense(32, activation='gelu')(value)
        feed = layers.Dense(16)(feed)
        value = layers.LayerNormalization(epsilon=1e-5)(layers.Add()([value, feed]))
    encoder = tf.keras.Model(channel, layers.Flatten()(value), name='shared_channel_patch_encoder')
    inputs = layers.Input((8, 6))
    channels = layers.Reshape((6, 8, 1))(layers.Permute((2, 1))(inputs))
    encoded = layers.TimeDistributed(encoder)(channels)
    value = layers.Dense(16, activation='relu')(layers.Flatten()(encoded))
    model = tf.keras.Model(inputs, layers.Dense(2)(value), name='mobility_patchtst_v1')
    model.compile(optimizer=tf.keras.optimizers.Adam(learning_rate=.001, clipnorm=1.),
                  loss='mse', jit_compile=False)
    return model


ARCHITECTURES = {
    'TCN': 'TCN16: residual causal k3 convolutions, dilation 1/2/4, last step, Dense16, Dense2',
    'GRU': 'GRU32, Dense16 relu, Dense2 linear',
    'PatchTST': 'Shared per-channel patches length4 stride2; width16 heads2 blocks2; joint Dense16/Dense2 task head',
}
