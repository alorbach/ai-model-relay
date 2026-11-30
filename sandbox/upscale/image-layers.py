"""Small inference-only replacements for training-library layer utilities."""
from torch import nn
from torch.nn.init import trunc_normal_


def to_2tuple(value):
    return value if isinstance(value, tuple) else (value, value)


class DropPath(nn.Module):
    def __init__(self, drop_prob=0., *args, **kwargs):
        super().__init__()
        self.drop_prob = drop_prob

    def forward(self, value):
        if self.training:
            raise ValueError('inference_only')
        return value
