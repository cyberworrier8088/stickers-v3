import asyncio
import random
import pygame

pygame.init()
screen = pygame.display.set_mode((480, 640))
pygame.display.set_caption("Sticker catcher")
clock = pygame.time.Clock()
font = pygame.font.Font(None, 40)

COLOURS = [(236, 55, 80), (51, 142, 218), (51, 214, 166), (255, 140, 55)]


def new_sticker():
    return {
        "x": random.randint(20, 460),
        "y": -20,
        "speed": random.uniform(3, 6),
        "colour": random.choice(COLOURS),
    }


async def main():
    basket = pygame.Rect(190, 580, 100, 24)
    stickers = [new_sticker()]
    score = 0
    lives = 3

    running = True
    while running:
        for event in pygame.event.get():
            if event.type == pygame.QUIT:
                running = False
            # press space to play again after losing
            if event.type == pygame.KEYDOWN and event.key == pygame.K_SPACE and lives == 0:
                stickers = [new_sticker()]
                score = 0
                lives = 3

        if lives > 0:
            # move the basket with the arrow keys
            keys = pygame.key.get_pressed()
            if keys[pygame.K_LEFT]:
                basket.x -= 7
            if keys[pygame.K_RIGHT]:
                basket.x += 7
            basket.clamp_ip(screen.get_rect())

            # every so often, drop another sticker
            if random.random() < 0.02:
                stickers.append(new_sticker())

            # go through a copy of the list, because we remove things from the real one
            for sticker in stickers[:]:
                sticker["y"] += sticker["speed"]
                if basket.collidepoint(sticker["x"], sticker["y"]):
                    stickers.remove(sticker)
                    score += 1
                elif sticker["y"] > 660:
                    stickers.remove(sticker)
                    lives = max(0, lives - 1)

        screen.fill((223, 227, 232))
        for sticker in stickers:
            pygame.draw.circle(screen, "white", (sticker["x"], sticker["y"]), 18)
            pygame.draw.circle(screen, sticker["colour"], (sticker["x"], sticker["y"]), 14)
        pygame.draw.rect(screen, (22, 24, 29), basket, border_radius=8)
        screen.blit(font.render(f"Score {score}   Lives {lives}", True, (22, 24, 29)), (16, 16))
        if lives == 0:
            message = font.render("Game over! Press space", True, (212, 42, 66))
            screen.blit(message, message.get_rect(center=(240, 320)))
        pygame.display.flip()

        clock.tick(60)
        await asyncio.sleep(0)


asyncio.run(main())
