//! Splendor AlphaZero core simulation engine, 120x symmetry, Gumbel MCTS,
//! external examiner bots, and C-ABI interface.

pub mod arena;
pub mod bots;
pub mod catalog;
pub mod encode;
pub mod ffi;
pub mod mcts;
pub mod rng;
pub mod rules;
pub mod selfplay;
pub mod symmetry;
